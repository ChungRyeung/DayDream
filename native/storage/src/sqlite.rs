//! All SQLite ABI calls live here. Load Microsoft's copy exclusively from
//! System32. A statement borrows the connection and its static bound strings.
use super::{BAD, Result, Rows, TOO_BIG, Value};
use std::{
    ffi::{CStr, CString, c_char, c_void},
    ptr::{null, null_mut},
    slice, str,
};
#[cfg(windows)]
use windows::{
    Win32::System::LibraryLoader::{GetProcAddress, LOAD_LIBRARY_SEARCH_SYSTEM32, LoadLibraryExW},
    core::{PCSTR, w},
};

type Ptr = *mut c_void;
type Text = *const c_char;
type ExecCallback =
    Option<unsafe extern "C" fn(Ptr, i32, *mut *mut c_char, *mut *mut c_char) -> i32>;
type Destructor = Option<unsafe extern "C" fn(Ptr)>;
macro_rules! api {
    ($($name:ident($($p:ty),*) -> $ret:ty),+ $(,)?)=>{
        struct Api { $( $name:unsafe extern "C" fn($($p),*) -> $ret ),+ }
        impl Api {

            #[cfg(target_os="linux")]
            fn load()->Result<Self>{
                // SAFETY: the SQLite ABI below is shared by both OS bindings.
                // Only fixed absolute paths are tried. Keep one reference alive
                // for the process so every loaded function pointer stays valid.
                static API: std::sync::OnceLock<Result<Api>>=std::sync::OnceLock::new();
                let api=API.get_or_init(|| unsafe {
                    let paths = [
                        c"/usr/lib/x86_64-linux-gnu/libsqlite3.so.0",
                        c"/usr/lib/aarch64-linux-gnu/libsqlite3.so.0",
                        c"/usr/lib64/libsqlite3.so.0",
                        c"/usr/lib/libsqlite3.so.0",
                        c"/lib64/libsqlite3.so.0",
                        c"/lib/libsqlite3.so.0",
                    ];
                    let lib=paths.iter().map(|path|libc::dlopen(path.as_ptr(),libc::RTLD_LOCAL|libc::RTLD_NOW))
                        .find(|h|!h.is_null()).ok_or(14)?;
                    Ok(Self{$(
                        $name: {
                            let symbol=concat!("sqlite3_",stringify!($name),"\0");
                            let p=libc::dlsym(lib,symbol.as_ptr().cast());
                            if p.is_null(){return Err(14)}
                            std::mem::transmute::<Ptr, unsafe extern "C" fn($($p),*)->$ret>(p)
                        }
                    ),+})
                }).as_ref().map_err(|&e| e)?;
                Ok(Self{$($name:api.$name),+})
            }
            #[cfg(windows)]
            fn load()->Result<Self>{
                // SAFETY: system DLL path only. This one-shot host keeps the DLL
                // loaded until exit. Signatures below match the SQLite C API.
                unsafe{
                    let lib=LoadLibraryExW(w!("winsqlite3.dll"),None,LOAD_LIBRARY_SEARCH_SYSTEM32).map_err(|_|14)?;
                    Ok(Self{$(
                        $name: {
                            let symbol=PCSTR(concat!("sqlite3_",stringify!($name),"\0").as_ptr());
                            let f=GetProcAddress(lib,symbol).ok_or(14)?;
                            std::mem::transmute::<unsafe extern "system" fn()->isize,unsafe extern "C" fn($($p),*)->$ret>(f)
                        }
                    ),+})
                }
            }
        }
    }
}
api! {
    open_v2(Text,*mut Ptr,i32,Text)->i32,
    close_v2(Ptr)->i32,
    backup_init(Ptr,Text,Ptr,Text)->Ptr,
    backup_step(Ptr,i32)->i32,
    backup_finish(Ptr)->i32,
    exec(Ptr,Text,ExecCallback,Ptr,*mut *mut c_char)->i32,
    get_autocommit(Ptr)->i32,
    changes(Ptr)->i32,
    last_insert_rowid(Ptr)->i64,
    prepare_v2(Ptr,Text,i32,*mut Ptr,*mut Text)->i32,
    finalize(Ptr)->i32,
    stmt_readonly(Ptr)->i32,
    bind_parameter_count(Ptr)->i32,
    bind_int64(Ptr,i32,i64)->i32,
    bind_text(Ptr,i32,Text,i32,Destructor)->i32,
    bind_null(Ptr,i32)->i32,
    step(Ptr)->i32,
    column_count(Ptr)->i32,
    column_name(Ptr,i32)->Text,
    column_type(Ptr,i32)->i32,
    column_text(Ptr,i32)->*const u8,
    column_bytes(Ptr,i32)->i32,
    column_int64(Ptr,i32)->i64,
}

pub(crate) struct Database {
    api: Api,
    db: Ptr,
}
impl Drop for Database {
    fn drop(&mut self) {
        // SAFETY: the only owner of this connection. No statement persists.
        unsafe {
            (self.api.close_v2)(self.db);
        }
    }
}
struct Statement<'a> {
    db: &'a Database,
    ptr: Ptr,
}
impl Drop for Statement<'_> {
    fn drop(&mut self) {
        // SAFETY: finalized before the statement's bound strings go out of scope.
        unsafe {
            (self.db.api.finalize)(self.ptr);
        }
    }
}
fn check(code: i32) -> Result<()> {
    if code == 0 { Ok(()) } else { Err(code) }
}
impl Database {
    /// Consistent, one-shot backup to a separately opened, create-new target.
    pub(crate) fn backup_into(&self, dst: &mut Database) -> Result<()> {
        if self.db == dst.db {
            return Err(BAD);
        }
        // SAFETY: both live handles are from the same WinSQLite DLL. The
        // destination is uniquely borrowed until the one finish call.
        unsafe {
            let copy = (self.api.backup_init)(dst.db, c"main".as_ptr(), self.db, c"main".as_ptr());
            if copy.is_null() {
                return Err(14);
            }
            let rc = (self.api.backup_step)(copy, -1);
            check((self.api.backup_finish)(copy))?;
            if rc != 101 {
                return Err(BAD);
            }
        }
        Ok(())
    }
    pub fn open(path: &str, mode: i32) -> Result<Self> {
        let api = Api::load()?;
        let name = CString::new(path).map_err(|_| BAD)?;
        let mut db = null_mut();
        // SAFETY: name is terminated, db writable, VFS is the system default.
        let rc = unsafe { (api.open_v2)(name.as_ptr(), &mut db, mode | 0x01000000, null()) };
        if db.is_null() {
            return Err(14);
        }
        let result = Self { api, db };
        check(rc)?;
        Ok(result)
    }
    pub fn transaction(&self) -> bool {
        // SAFETY: db remains open during this synchronous session.
        unsafe { (self.api.get_autocommit)(self.db) == 0 }
    }
    pub fn response(&self, rows: Rows) -> Result<Vec<u8>> {
        // SAFETY: same thread and database as the preceding statement.
        unsafe {
            rows.encode(
                self.transaction(),
                (self.api.changes)(self.db),
                (self.api.last_insert_rowid)(self.db),
            )
        }
    }
    pub fn exec(&self, sql: &str) -> Result<()> {
        let q = CString::new(sql).map_err(|_| BAD)?;
        // SAFETY: a terminated, trusted batch. No callback or allocated error message.
        unsafe {
            check((self.api.exec)(
                self.db,
                q.as_ptr(),
                None,
                null_mut(),
                null_mut(),
            ))
        }
    }
    pub fn query(&self, sql: &str, args: &[Value], mode: u8) -> Result<Rows> {
        let q = CString::new(sql).map_err(|_| BAD)?;
        let a = &self.api;
        let mut p = null_mut();
        let mut tail = null();
        // SAFETY: valid NUL-terminated SQL and output pointers. tail points into
        // q. No second statement may follow a parameterized query.
        unsafe {
            check((a.prepare_v2)(self.db, q.as_ptr(), -1, &mut p, &mut tail))?;
            if p.is_null() {
                return Err(BAD);
            }
            let stmt = Statement { db: self, ptr: p };
            if tail.is_null() || *tail != 0 || (a.bind_parameter_count)(p) as usize != args.len() {
                return Err(BAD);
            }
            if mode != 4 && mode != 6 && (a.stmt_readonly)(p) == 0 {
                return Err(BAD);
            }
            // SAFETY: the statement is finalized before returning. The borrowed
            // text bytes stay fixed throughout SQLite's SQLITE_STATIC lifetime.
            for (i, v) in args.iter().enumerate() {
                let pos = i as i32 + 1;
                check(match v {
                    Value::Null => (a.bind_null)(p, pos),
                    Value::Integer(n) => (a.bind_int64)(p, pos, *n),
                    Value::Text(s) => {
                        (a.bind_text)(p, pos, s.as_ptr().cast(), s.len() as i32, None)
                    }
                })?;
            }
            stmt.collect(mode)
        }
    }
}
impl Statement<'_> {
    fn collect(&self, mode: u8) -> Result<Rows> {
        let p = self.ptr;
        let a = &self.db.api;
        let mut rows = Rows::default();
        // SAFETY: inspect only declared columns and copy each value before
        // advancing. A null string pointer from SQLite is treated as failure.
        unsafe {
            let n = (a.column_count)(p);
            if !(0..=128).contains(&n) {
                return Err(TOO_BIG);
            }
            for col in 0..n {
                let name = (a.column_name)(p, col);
                if name.is_null() {
                    return Err(7);
                }
                rows.names
                    .push(CStr::from_ptr(name).to_str().map_err(|_| BAD)?.to_owned());
            }
            loop {
                match (a.step)(p) {
                    101 => break,
                    100 => {}
                    error => return Err(error),
                }
                if mode == 4 {
                    continue;
                }
                let mut row = vec![];
                for col in 0..n {
                    row.push(match (a.column_type)(p, col) {
                        1 => Value::Integer((a.column_int64)(p, col)),
                        3 => {
                            let text = (a.column_text)(p, col);
                            let length = (a.column_bytes)(p, col) as usize;
                            if text.is_null() || length > super::MAX_FRAME {
                                return Err(TOO_BIG);
                            }
                            let bytes = slice::from_raw_parts(text, length);
                            Value::Text(str::from_utf8(bytes).map_err(|_| BAD)?.to_owned())
                        }
                        5 => Value::Null,
                        _ => return Err(BAD),
                    });
                }
                rows.push(row)?;
                if mode == 2 {
                    break;
                }
            }
        }
        Ok(rows)
    }
}
