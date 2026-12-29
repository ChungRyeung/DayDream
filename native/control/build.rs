use std::{env, fs, path::PathBuf, process::Command};

fn main() {
    let out = PathBuf::from(env::var_os("OUT_DIR").unwrap());
    // The original compatibility ZIP still carries the M9 version and
    // manifest. Select that format only in the compatibility build.
    let version = if env::var_os("CARGO_FEATURE_NATIVE_SERVICE").is_some() {
        env!("CARGO_PKG_VERSION")
    } else {
        include_str!("Cargo.toml")
            .split_once("[package.metadata.daydream-compatibility]")
            .and_then(|(_, rest)| rest.split('"').nth(1))
            .expect("M9 package version")
    };
    println!("cargo:rustc-env=DD_CONTROL_VERSION={version}");
    println!("cargo:rerun-if-changed=Cargo.toml");
    println!("cargo:rerun-if-env-changed=DD_RELEASE_LIST");
    println!("cargo:rerun-if-env-changed=DD_RESOURCE_COMPILER");
    let manifest = if let Some(name) = env::var_os("DD_RELEASE_LIST") {
        let path = PathBuf::from(name);
        println!("cargo:rerun-if-changed={}", path.display());
        let text = fs::read_to_string(&path).expect("Windows release input");
        assert_eq!(text.lines().next(), Some(version));
        text
    } else {
        String::new()
    };
    fs::write(out.join("payload.txt"), manifest).unwrap();
    if let Some(rc) = env::var_os("DD_RESOURCE_COMPILER") {
        let icon = PathBuf::from("../../web/daydream.ico")
            .canonicalize()
            .unwrap();
        println!("cargo:rerun-if-changed=../../web/daydream.ico");
        let data = format!(
            r#"1 ICON "{}"
1 VERSIONINFO
FILEVERSION {},0
PRODUCTVERSION {},0
FILEOS 0x40004
FILETYPE 1
BEGIN
  BLOCK "StringFileInfo"
  BEGIN
    BLOCK "040904B0"
    BEGIN
      VALUE "FileDescription", "DayDream"
      VALUE "FileVersion", "{version}"
      VALUE "ProductName", "DayDream"
      VALUE "ProductVersion", "{version}"
      VALUE "OriginalFilename", "DayDream.exe"
    END
  END
  BLOCK "VarFileInfo"
  BEGIN
    VALUE "Translation", 0x409, 1200
  END
END
"#,
            icon.display().to_string().replace('\\', "/"),
            version.replace('.', ","),
            version.replace('.', ",")
        );
        fs::write(out.join("app.rc"), data).unwrap();
        assert!(
            Command::new(rc)
                .current_dir(&out)
                .args(["/nologo", "/fo", "app.res", "app.rc"])
                .status()
                .unwrap()
                .success()
        );
        println!("cargo:rustc-link-arg={}", out.join("app.res").display());
    }
}
