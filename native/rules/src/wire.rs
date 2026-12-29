//! Length delimited IPC. Object keys retain insertion order, integers stay exact.
use super::V;
use std::collections::HashSet;
const SAFE: u64 = 9_007_199_254_740_991;

fn pop<'a>(input: &mut &'a [u8], n: usize) -> Option<&'a [u8]> {
    let (v, rest) = input.split_at_checked(n)?;
    *input = rest;
    Some(v)
}
fn count(input: &mut &[u8]) -> Option<usize> {
    Some(u32::from_le_bytes(pop(input, 4)?.try_into().ok()?) as usize)
}
fn string(input: &mut &[u8]) -> Option<String> {
    let n = count(input)?;
    Some(std::str::from_utf8(pop(input, n)?).ok()?.to_owned())
}
fn value(input: &mut &[u8], depth: usize, budget: &mut usize) -> Option<V> {
    if depth > 48 {
        return None;
    }
    *budget = budget.checked_sub(1)?;
    match pop(input, 1)?[0] {
        0 => Some(V::Null),
        1 => Some(V::Bool(false)),
        2 => Some(V::Bool(true)),
        3 => {
            let i = i64::from_le_bytes(pop(input, 8)?.try_into().ok()?);
            (i.unsigned_abs() <= SAFE).then_some(V::Num(i))
        }
        4 => Some(V::Str(string(input)?)),
        5 => {
            let n = count(input)?;
            if n > *budget || n > input.len() {
                return None;
            }
            let mut out = vec![];
            for _ in 0..n {
                out.push(value(input, depth + 1, budget)?)
            }
            Some(V::Arr(out))
        }
        6 => {
            let n = count(input)?;
            if n > *budget || n > input.len() / 5 {
                return None;
            }
            let mut out = vec![];
            let mut seen = HashSet::new();
            for _ in 0..n {
                let k = string(input)?;
                if !seen.insert(k.clone()) {
                    return None;
                }
                out.push((k, value(input, depth + 1, budget)?))
            }
            Some(V::Obj(out))
        }
        _ => None,
    }
}
/// Require exactly one complete value with valid Unicode and unique object keys.
pub fn decode(mut input: &[u8]) -> Option<V> {
    let out = value(&mut input, 0, &mut 250_000)?;
    input.is_empty().then_some(out)
}
fn size(out: &mut Vec<u8>, n: usize) {
    out.extend_from_slice(&(n as u32).to_le_bytes())
}
fn text(out: &mut Vec<u8>, s: &str) {
    size(out, s.len());
    out.extend_from_slice(s.as_bytes())
}
fn write(v: &V, out: &mut Vec<u8>) -> Option<()> {
    if out.len() > 4_194_304 {
        return None;
    }
    match v {
        V::Null => out.push(0),
        V::Bool(b) => out.push(1 + u8::from(*b)),
        V::Num(i) => {
            if i.unsigned_abs() > SAFE {
                return None;
            }
            out.push(3);
            out.extend_from_slice(&i.to_le_bytes())
        }
        V::Str(s) => {
            out.push(4);
            text(out, s)
        }
        V::Arr(a) => {
            out.push(5);
            size(out, a.len());
            for item in a {
                write(item, out)?
            }
        }
        V::Obj(a) => {
            out.push(6);
            size(out, a.len());
            for (k, v) in a {
                text(out, k);
                write(v, out)?
            }
        }
    }
    Some(())
}
/// Encode a response without the enclosing u32 size.
pub fn encode(v: &V) -> Option<Vec<u8>> {
    let mut out = vec![];
    write(v, &mut out)?;
    (out.len() <= 4_194_304).then_some(out)
}
#[test]
fn wire_boundaries() {
    let v = V::object([(
        "하나",
        V::Arr(vec![
            V::from("😀"),
            V::Null,
            V::from(i64::MIN + 9223372036854775807),
        ]),
    )]);
    let bytes = encode(&v).unwrap();
    assert_eq!(decode(&bytes), Some(v));
    for n in 0..bytes.len() {
        assert!(decode(&bytes[..n]).is_none())
    }
    assert_eq!(encode(&V::Num(i64::MIN)), None);
    assert_eq!(decode(&[4, 1, 0, 0, 0, 255]), None);
    assert_eq!(decode(&[5, 255, 255, 255, 255]), None);
}
