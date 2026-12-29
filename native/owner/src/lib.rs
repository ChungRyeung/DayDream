//! Local provider policy. A connection is usable only while Windows confirms
//! the peer and the signed provider image. No discovery or model calls occur.
#![deny(unsafe_code)]

#[cfg(windows)]
#[allow(unsafe_code)]
mod win;

/// Read-only NTFS checks shared with the isolated transaction worker.
#[cfg(windows)]
pub use win::files as ntfs;
#[cfg(windows)]
pub use win::push::PushIdentity;

/// Verify a connected loopback peer against the packaged executable before
/// disclosing any local request, credential, project name or input bytes.
#[cfg(windows)]
pub fn service(server: u16, client: u16, pid: u32, exe: &std::path::Path) -> bool {
    win::service(server, client, pid, exe)
}

/// Read-only NTFS preflight. No create, rename, write or restore operation.
/// The input is a bounded list of path and original identity pairs on stdin.
#[cfg(windows)]
pub fn preflight(raw: bool) -> Result<String, u8> {
    win::files::read_batch(raw)
}

/// An unsupported host cannot inspect NTFS metadata.
#[cfg(not(windows))]
pub fn preflight(_: bool) -> Result<String, u8> {
    Err(33)
}

#[derive(Copy, Clone, Debug, PartialEq)]
enum Product {
    Ollama,
    Studio,
    Link,
}

impl Product {
    fn target(provider: &str, method: &str, path: &str) -> Option<Self> {
        match (provider, method, path) {
            ("ollama", "CHECK", "-")
            | ("ollama", "GET", "/api/version" | "/api/status" | "/api/tags" | "/api/ps")
            | ("ollama", "POST", "/api/show" | "/api/chat") => Some(Self::Ollama),
            ("lmstudio", "CHECK", "-")
            | ("lmstudio", "GET", "/api/v1/models")
            | ("lmstudio", "POST", "/v1/chat/completions") => Some(Self::Studio),
            _ => None,
        }
    }
    fn port(self) -> Option<u16> {
        match self {
            Self::Ollama => Some(11434),
            Self::Studio => Some(1234),
            Self::Link => None,
        }
    }
    fn accepts(self, name: &str, signer: &str) -> bool {
        let signer = signer.to_ascii_lowercase().replace(',', "");
        let pair = (name.to_ascii_lowercase(), signer.trim_end_matches('.'));
        match self {
            Self::Ollama => pair.0 == "ollama.exe" && pair.1 == "ollama inc",
            Self::Studio => {
                matches!(pair.0.as_str(), "lm studio.exe" | "llmster.exe")
                    && pair.1 == "element labs inc"
            }
            Self::Link => pair.0 == "lms.exe" && pair.1 == "element labs inc",
        }
    }
}

/// Verify the exact peer or the LM Link status tool. Return evidence to
/// the private caller only. Errors are opaque and never authorize a retry.
///
/// CHECK concerns an already connected socket. It never initiates a request.
///
/// ~~~
/// let args = ["ollama", "1", "1", "POST", "/api/pull"].map(str::to_owned);
/// assert!(dd_owner::admit(&args).is_none());
/// ~~~
#[cfg(windows)]
pub fn admit(args: &[String]) -> Option<String> {
    match args {
        [mode, path] if mode == "link" => win::link(path),
        [provider, port, pid, method, path] => {
            let product = Product::target(provider, method, path)?;
            let port = port.parse::<u16>().ok()?;
            let pid = pid.parse::<u32>().ok()?;
            if port == 0 || port == product.port()? || pid == 0 {
                return None;
            }
            let identity = win::inspect(product, port, pid)?;
            Some(format!("{identity}\n{method}\n{path}"))
        }
        _ => None,
    }
}

/// The admission helper only supports Windows.
#[cfg(not(windows))]
pub fn admit(_: &[String]) -> Option<String> {
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn operation_is_provider_scoped_and_has_no_pull_or_proxy() {
        for p in [
            "/api/pull",
            "/api/chat?forward=true",
            "//api/chat",
            "/api/delete",
            "/v1/chat/completions",
        ] {
            assert_eq!(Product::target("ollama", "POST", p), None);
        }
        for p in ["/api/chat", "/api/show"] {
            assert_eq!(Product::target("ollama", "POST", p), Some(Product::Ollama));
            assert_eq!(Product::target("lmstudio", "POST", p), None);
            assert_eq!(Product::target("ollama", "GET", p), None);
        }
        assert_eq!(
            Product::target("lmstudio", "GET", "/api/v1/models")
                .unwrap()
                .port(),
            Some(1234)
        );
        assert_eq!(
            Product::target("ollama", "GET", "/api/ps").unwrap().port(),
            Some(11434)
        );
    }

    #[test]
    fn names_are_not_substitutable_even_with_a_valid_signature() {
        assert!(Product::Ollama.accepts("Ollama.exe", "Ollama, Inc."));
        assert!(!Product::Ollama.accepts("ollama.exe", "Ollama Inc. Labs"));
        assert!(!Product::Ollama.accepts("ollama.exe", "Element Labs, Inc."));
        assert!(Product::Studio.accepts("LM Studio.exe", "Element Labs Inc."));
        assert!(Product::Studio.accepts("llmster.exe", "Element Labs Inc."));
        assert!(Product::Link.accepts("lms.exe", "Element Labs Inc."));
        assert!(!Product::Studio.accepts("lms.exe", "Element Labs Inc."));
        assert!(!Product::Link.accepts("LM Studio.exe", "Element Labs Inc."));
    }
}
