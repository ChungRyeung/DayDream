//! Web Push sends only an empty wake-up. The browser endpoint, VAPID key
//! and consent are scoped to the device session and never enter storage.
use super::*;
use base64::prelude::{BASE64_URL_SAFE_NO_PAD as B64, Engine as _};
use dd_owner::PushIdentity;
use sha2::{Digest, Sha256};
use std::{
    net::IpAddr,
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
};
use ureq::{
    Agent,
    tls::{RootCerts, TlsConfig, TlsProvider},
    unversioned::{
        resolver::{DefaultResolver, ResolvedSocketAddrs, Resolver},
        transport::{DefaultConnector, NextTimeout},
    },
};

fn contact(value: &str) -> bool {
    let Some((local, domain)) = value
        .strip_prefix("mailto:")
        .and_then(|s| s.split_once('@'))
    else {
        return false;
    };
    value.len() <= 240
        && !local.is_empty()
        && local
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || b"_.+-".contains(&c))
        && domain
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || b".-".contains(&c))
        && domain.rsplit_once('.').is_some_and(|(host, tld)| {
            !host.is_empty() && tld.len() >= 2 && tld.bytes().all(|c| c.is_ascii_alphabetic())
        })
}
fn audience(endpoint: &str) -> Option<String> {
    let (host, path) = endpoint.strip_prefix("https://")?.split_once('/')?;
    if endpoint.len() > 2048
        || path.len() < 16
        || !path
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || b"_-.:/=~".contains(&c))
        || path.split('/').any(|s| matches!(s, "" | ".." | "."))
    {
        return None;
    }
    match host {
        "fcm.googleapis.com" if path.starts_with("fcm/send/") || path.starts_with("wp/") => {}
        "updates.push.services.mozilla.com" if path.starts_with("wpush/") => {}
        "web.push.apple.com" => {}
        _ => return None,
    }
    Some(format!("https://{host}"))
}
fn public(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v) => {
            let [a, b, c, _] = v.octets();
            a != 0
                && a < 224
                && !v.is_private()
                && !v.is_loopback()
                && !v.is_link_local()
                && !v.is_documentation()
                && !matches!(
                    (a, b, c),
                    (100, 64..=127, _) | (192, 0, 0) | (192, 88, 99) | (198, 18 | 19, _)
                )
        }
        IpAddr::V6(v) => {
            let [a, b, ..] = v.segments();
            (0x2000..=0x3fff).contains(&a)
                && !matches!(
                    (a, b),
                    (0x2001, 0..=0x1ff | 0xdb8) | (0x2002, _) | (0x3fff, _)
                )
        }
    }
}
#[derive(Debug)]
struct PublicOnly;
impl Resolver for PublicOnly {
    fn resolve(
        &self,
        uri: &ureq::http::Uri,
        config: &ureq::config::Config,
        timeout: NextTimeout,
    ) -> Result<ResolvedSocketAddrs, ureq::Error> {
        let addrs = DefaultResolver::default().resolve(uri, config, timeout)?;
        if addrs.is_empty() || !addrs.iter().all(|a| a.port() == 443 && public(a.ip())) {
            return Err(ureq::Error::HostNotFound);
        }
        Ok(addrs)
    }
}
fn agent() -> Agent {
    let tls = TlsConfig::builder()
        .provider(if cfg!(target_os = "linux") {
            TlsProvider::Rustls
        } else {
            TlsProvider::NativeTls
        })
        .root_certs(if cfg!(target_os = "linux") {
            RootCerts::WebPki
        } else {
            RootCerts::PlatformVerifier
        })
        .build();
    let config = Agent::config_builder()
        .https_only(true)
        .tls_config(tls)
        .proxy(None)
        .max_redirects(0)
        .max_redirects_will_error(true)
        .http_status_as_error(false)
        .max_idle_connections(0)
        .max_idle_connections_per_host(0)
        .max_response_header_size(8192)
        .timeout_resolve(Some(Duration::from_secs(3)))
        .timeout_global(Some(Duration::from_secs(6)))
        .build();
    Agent::with_parts(config, DefaultConnector::default(), PublicOnly)
}

fn topic(state: &str) -> Option<&'static str> {
    Some(match state {
        "question" => "question",
        "review" => "waiting",
        "failed" => "failed",
        "recovery_required" => "recovery",
        "applied" | "restored" | "undone" | "cancelled" | "completed" => "complete",
        _ => return None,
    })
}
struct Subscription {
    endpoint: String,
    topics: Vec<String>,
    previous: std::collections::BTreeMap<String, String>,
    pending: std::collections::BTreeSet<String>,
    live: Arc<AtomicBool>,
}
impl Drop for Subscription {
    fn drop(&mut self) {
        self.live.store(false, Ordering::Release)
    }
}
pub(super) struct Push {
    id: PushIdentity,
    key: String,
    contact: String,
    epoch: String,
    subscription: Option<Subscription>,
    next: Instant,
}
impl Push {
    pub fn new() -> Option<Self> {
        let email = std::env::var("DAYDREAM_WEB_PUSH_CONTACT").ok()?;
        if !contact(&email) {
            return None;
        }
        let id = PushIdentity::generate()?;
        let key = B64.encode(id.public()?);
        Some(Self {
            id,
            key,
            contact: email,
            epoch: secret().ok()?,
            subscription: None,
            next: Instant::now(),
        })
    }
    pub fn info(&self) -> Value {
        json!({"publicKey":self.key,"epoch":self.epoch,"subscribed":self.subscription.is_some()})
    }
    pub fn change(&mut self, body: &[u8]) -> Checked<Value> {
        #[derive(Deserialize)]
        #[serde(deny_unknown_fields, rename_all = "camelCase")]
        struct Change {
            epoch: String,
            #[serde(default)]
            disable: bool,
            #[serde(default)]
            endpoint: String,
            #[serde(default)]
            public_key: String,
            #[serde(default)]
            topics: Vec<String>,
        }
        let change: Change = serde_json::from_slice(body).map_err(|_| BAD)?;
        if !matches(&self.epoch, &change.epoch) {
            return Err(STALE);
        }
        let update = if change.disable {
            None
        } else {
            if audience(&change.endpoint).is_none()
                || change.public_key != self.key
                || !(1..=5).contains(&change.topics.len())
                || change.topics.iter().any(|s| {
                    !matches!(
                        s.as_str(),
                        "waiting" | "question" | "failed" | "recovery" | "complete"
                    )
                })
            {
                return Err(BAD);
            }
            Some(Subscription {
                endpoint: change.endpoint,
                topics: change.topics,
                previous: Default::default(),
                pending: Default::default(),
                live: Arc::new(AtomicBool::new(true)),
            })
        };
        self.epoch = secret()?;
        self.subscription = update;
        Ok(self.info())
    }
    fn authorization(&self, url: &str) -> Option<String> {
        let header = B64.encode(br#"{"typ":"JWT","alg":"ES256"}"#);
        let content = B64.encode(
            json!({"aud":audience(url)?,"sub":self.contact,"exp":crate::epoch()+300})
                .to_string()
                .as_bytes(),
        );
        let input = format!("{header}.{content}");
        let digest: [u8; 32] = Sha256::digest(input.as_bytes()).into();
        let signature = B64.encode(self.id.sign(&digest)?);
        Some(format!("vapid t={input}.{signature}, k={}", self.key))
    }
    pub fn tick<'a>(&mut self, runs: impl Iterator<Item = (&'a str, &'a str)>) {
        let Some(sub) = self.subscription.as_mut() else {
            return;
        };
        if !sub.live.load(Ordering::Acquire) {
            self.subscription = None;
            return;
        }
        let current = runs.collect::<Vec<_>>();
        sub.previous
            .retain(|id, _| current.iter().any(|(run, _)| id == run));
        sub.pending.retain(|id| sub.previous.contains_key(id));
        for (id, state) in current {
            if let Some(old) = sub.previous.get_mut(id) {
                if old != state {
                    *old = state.to_owned();
                    if topic(state).is_some_and(|t| sub.topics.iter().any(|v| v == t)) {
                        sub.pending.insert(id.to_owned());
                    } else {
                        sub.pending.remove(id);
                    }
                }
            } else {
                sub.previous.insert(id.to_owned(), state.to_owned());
            }
        }
        if sub.pending.is_empty() || Instant::now() < self.next {
            return;
        }
        sub.pending.clear();
        self.next = Instant::now() + Duration::from_secs(30);
        let endpoint = sub.endpoint.clone();
        let live = sub.live.clone();
        let Some(auth) = self.authorization(&endpoint) else {
            return;
        };
        let _ = std::thread::Builder::new()
            .name("mobile-wake".into())
            .spawn(move || {
                if !live.load(Ordering::Acquire) {
                    return;
                }
                let reply = agent()
                    .post(&endpoint)
                    .header("authorization", auth)
                    .header("ttl", "60")
                    .header("content-length", "0")
                    .send_empty();
                if reply.is_ok_and(|r| matches!(r.status().as_u16(), 404 | 410)) {
                    live.store(false, Ordering::Release)
                }
            });
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn push_targets_and_public_resolution() {
        assert!(contact("mailto:tester@example.test"));
        assert!(!contact("mailto:@example.test"));
        let uri = "https://fcm.googleapis.com/fcm/send/0123456789abcdef";
        assert_eq!(audience(uri).as_deref(), Some("https://fcm.googleapis.com"));
        for url in [
            format!("{uri}?v=1"),
            uri.replace("googleapis.com", "googleapis.com.evil"),
            uri.replace("fcm/send", "admin"),
            uri.replace("https", "http"),
        ] {
            assert!(audience(&url).is_none())
        }
        for ip in [
            "192.168.1.1",
            "169.254.169.254",
            "127.0.0.1",
            "::1",
            "::ffff:127.0.0.1",
            "2001:db8::1",
        ] {
            assert!(!public(ip.parse().unwrap()))
        }
    }
    #[test]
    fn empty_wake_identity_and_revocation() {
        let id = PushIdentity::generate().unwrap();
        let mut push = Push {
            id,
            key: "abc".into(),
            contact: "mailto:person@example.test".into(),
            epoch: "init".into(),
            subscription: None,
            next: Instant::now(),
        };
        let url = "https://web.push.apple.com/0123456789abcdef";
        assert!(push.authorization(url).unwrap().starts_with("vapid t="));
        let body = json!({"epoch":"init","publicKey":"abc","endpoint":url,"topics":["waiting"]})
            .to_string();
        push.change(body.as_bytes()).unwrap();
        let live = push.subscription.as_ref().unwrap().live.clone();
        assert_eq!(push.change(body.as_bytes()).unwrap_err(), STALE);
        push.change(
            json!({"epoch":push.epoch,"disable":true})
                .to_string()
                .as_bytes(),
        )
        .unwrap();
        assert!(!live.load(Ordering::Acquire));
    }
}
