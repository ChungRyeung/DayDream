//! Credential-shaped text must never be sent to a provider, serialized as a
//! model name, or returned as a workflow result. Mirrors shared/contracts.ts.
#![forbid(unsafe_code)]

fn token(s: &str, alphabet: &[u8], min: usize) -> bool {
    s.len() >= min
        && s.as_bytes()[..min]
            .iter()
            .all(|c| c.is_ascii_alphanumeric() || alphabet.contains(c))
}

/// Detect probable API keys, bearer tokens, passwords and private keys.
/// Pure text check, without accessing credentials or environment variables.
pub fn looks_secret(text: &str) -> bool {
    let text = text.to_ascii_lowercase();
    if text.lines().any(|line| {
        line.split_once("-----begin ")
            .is_some_and(|(_, rest)| rest.contains("private key-----"))
    }) {
        return true;
    }
    for (i, c) in text.char_indices() {
        let s = &text[i..];
        if matches!(c, 's' | 'g' | 'x' | 'a' | 'h')
            && (i == 0
                || !(text.as_bytes()[i - 1].is_ascii_alphanumeric()
                    || text.as_bytes()[i - 1] == b'_'))
            && [
                "sk-",
                "ghp_",
                "gho_",
                "ghu_",
                "ghs_",
                "ghr_",
                "github_pat_",
                "xai-",
                "aiza",
                "hf_",
            ]
            .iter()
            .any(|p| s.strip_prefix(p).is_some_and(|t| token(t, b"_-", 16)))
        {
            return true;
        }
        if c == 'b'
            && s.strip_prefix("bearer").is_some_and(|t| {
                t.starts_with(char::is_whitespace) && token(t.trim_start(), b"_.-", 16)
            })
        {
            return true;
        }
        if matches!(c, 'a' | 'p' | 's') {
            for key in [
                "api_key",
                "api-key",
                "apikey",
                "password",
                "access_token",
                "access-token",
                "accesstoken",
                "secret",
            ] {
                if let Some(value) = s.strip_prefix(key).and_then(|t| {
                    t.trim_start_matches(['"', '\''])
                        .trim_start()
                        .strip_prefix([':', '='])
                }) {
                    let value = value.trim_start();
                    if token(
                        value.strip_prefix(['"', '\'']).unwrap_or(value),
                        b"_./+=-",
                        8,
                    ) {
                        return true;
                    }
                }
            }
        }
    }
    false
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn sensitive_fields() {
        for text in [
            "API_KEY=abcdefgh",
            "accessToken : 'abc01798'",
            "한글 {\"password\":\"abcdefgh\"}",
            "bEaReR 0123456789abcdefgh",
            "-----BEGIN RSA PRIVATE KEY-----",
        ] {
            assert!(looks_secret(text));
        }
        assert!(!looks_secret(
            "call getPassword() here, use a fake api_key = 'short'"
        ));
    }
}
