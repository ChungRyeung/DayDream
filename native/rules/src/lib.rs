//! Pure projections for DayDream. The caller owns all effects and approvals.
#![forbid(unsafe_code)]
mod contract;
mod domain;
mod graph;
mod resource;
mod wire;
pub use wire::{decode, encode};

/// Bounded, integral subset of the existing JS data contract.
///
/// >>> # Example
/// ```
/// use dd_rules::V;
/// let doc=V::object([("test",V::from(true))]);
/// assert_eq!(doc.get("test").and_then(V::flag),Some(true));
/// ```
#[derive(Clone, Debug, PartialEq)]
pub enum V {
    Null,
    Bool(bool),
    Num(i64),
    Str(String),
    Arr(Vec<V>),
    Obj(Vec<(String, V)>),
}
impl V {
    pub fn text(&self) -> Option<&str> {
        if let Self::Str(x) = self {
            Some(x)
        } else {
            None
        }
    }
    pub fn num(&self) -> Option<i64> {
        if let Self::Num(x) = self {
            Some(*x)
        } else {
            None
        }
    }
    pub fn flag(&self) -> Option<bool> {
        if let Self::Bool(x) = self {
            Some(*x)
        } else {
            None
        }
    }
    pub fn list(&self) -> Option<&[V]> {
        if let Self::Arr(x) = self {
            Some(x)
        } else {
            None
        }
    }
    pub fn get(&self, k: &str) -> Option<&V> {
        if let Self::Obj(entries) = self {
            entries.iter().find(|(key, _)| key == k).map(|(_, v)| v)
        } else {
            None
        }
    }
    pub fn object<const N: usize>(pairs: [(&str, V); N]) -> V {
        Self::Obj(pairs.into_iter().map(|(k, v)| (k.into(), v)).collect())
    }
}
impl From<&str> for V {
    fn from(s: &str) -> V {
        Self::Str(s.into())
    }
}
impl From<String> for V {
    fn from(s: String) -> V {
        Self::Str(s)
    }
}
impl From<bool> for V {
    fn from(s: bool) -> V {
        Self::Bool(s)
    }
}
impl From<i64> for V {
    fn from(s: i64) -> V {
        Self::Num(s)
    }
}
impl From<usize> for V {
    fn from(s: usize) -> V {
        Self::Num(s as i64)
    }
}

/// Evaluate one operation without opening profiles, executing commands or writing files.
pub fn evaluate(op: &str, v: &V) -> Option<V> {
    match op.split_once('.')?.0 {
        "domain" => domain::evaluate(op, v),
        "graph" => graph::evaluate(op, v),
        "contract" => contract::evaluate(op, v),
        "resource" => resource::evaluate(op, v),
        _ => None,
    }
}
