//! One private child, strict request/reply order. EOF closes the worker.
#![forbid(unsafe_code)]
use dd_rules::{V, decode, encode, evaluate};
use std::io::{self, Read, Write};

fn request(bytes: &[u8]) -> Option<Vec<u8>> {
    let frame = decode(bytes)?;
    let [V::Str(op), data] = frame.list()? else {
        return None;
    };
    encode(&evaluate(op, data)?)
}
fn main() -> io::Result<()> {
    let (mut input, mut output) = (io::stdin().lock(), io::stdout().lock());
    let mut len = [0u8; 4];
    while input.read_exact(&mut len).is_ok() {
        let n = u32::from_le_bytes(len) as usize;
        if !(1..=4194304).contains(&n) {
            break;
        }
        let mut bytes = vec![0; n];
        input.read_exact(&mut bytes)?;
        let reply = request(&bytes).unwrap_or_default();
        output.write_all(&(reply.len() as u32).to_le_bytes())?;
        output.write_all(&reply)?;
        output.flush()?;
    }
    Ok(())
}
