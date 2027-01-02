use super::*;

fn example() -> Rate {
    Rate {
        provider: "openai-api".into(),
        model: "example".into(),
        input: 1000,
        output: 3000,
    }
}
struct File(PathBuf);
impl File {
    fn create() -> Self {
        let path = std::env::temp_dir().join(format!("budget-{}.json", crate::nonce().unwrap()));
        let mut book = Book {
            limit: 100_000,
            rates: vec![example()],
            ..Default::default()
        };
        book.persist(&path).unwrap();
        Self(path)
    }
    fn plan(&self, amount: u64) -> Plan {
        let book = Book::load(&self.0).unwrap();
        Plan {
            path: self.0.clone(),
            revision: book.revision,
            rate: book.rates[0].clone(),
            amount,
        }
    }
}
impl Drop for File {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
    }
}

#[test]
fn decimal_rates_are_exact_and_bounded() {
    for x in [
        "-1",
        "0.0001",
        "1e3",
        "NaN",
        "1.0.0",
        "1 0",
        "1000.001",
        "18446744073709551615",
    ] {
        assert!(amount(x, 3, 1_000_000).is_err());
    }
    assert_eq!(amount("0.001", 3, 1_000_000).unwrap(), 1);
    assert_eq!(amount("0.000000001", 9, MAX).unwrap(), 1);
    assert_eq!(amount("100000", 9, MAX).unwrap(), MAX);
    assert_eq!(example().cost(1_000_000, 2_000_000).unwrap(), 7_000_000_000);
    assert!(example().cost(u64::MAX, 0).is_err());
}
#[test]
fn concurrent_runs_revalidate_and_settle_at_reserved_price() {
    let file = File::create();
    let stale = file.plan(60_000);
    let first = file.plan(60_000).reserve("first").unwrap();
    assert!(matches!(stale.reserve("second"),Err(e) if e==STALE));
    assert!(matches!(file.plan(40_001).reserve("second"),Err(e) if e==LIMIT));
    let second = file.plan(40_000).reserve("second").unwrap();
    let mut edited = Book::load(&file.0).unwrap();
    assert_eq!(edited.available().unwrap(), 0);
    edited.rates[0].input = 9900;
    edited.persist(&file.0).unwrap();
    assert_eq!(first.settle((10, 10)).unwrap(), 40_000);
    assert_eq!(Book::load(&file.0).unwrap().available().unwrap(), 20_000);
    assert_eq!(second.settle((8, 4)).unwrap(), 20_000);
    let final_book = Book::load(&file.0).unwrap();
    assert_eq!(final_book.spent, 60_000);
    assert_eq!(final_book.available().unwrap(), 40_000);
}
#[test]
fn interrupted_usage_and_invalid_journal_fail_closed() {
    let file = File::create();
    drop(file.plan(20_000).reserve("lost").unwrap());
    assert!(
        file.plan(30_000)
            .reserve("unknown")
            .unwrap()
            .settle((0, 0))
            .is_err()
    );
    let mut restored = Book::load(&file.0).unwrap();
    assert_eq!(restored.held().unwrap(), 50_000);
    restored.close("lost", 90_000).unwrap();
    assert!(restored.close("lost", 0).is_err());
    restored.persist(&file.0).unwrap();
    assert_eq!(Book::load(&file.0).unwrap().available().unwrap(), 0);
    std::fs::write(&file.0, "{}").unwrap();
    assert!(Book::load(&file.0).is_err());
}

#[test]
fn quote_uses_exact_model_current_limits_and_request_size() {
    let file = File::create();
    let mut node: Node = serde_json::from_value(serde_json::json!({
        "id":"agent","kind":"Agent","config":{"model":"example","provider":"openai-api"}
    }))
    .unwrap();
    assert!(matches!(price(file.0.clone(),&node,10),Err(e) if e==LIMIT));
    let mut b = Book::load(&file.0).unwrap();
    b.limit = example().cost(512 + 1024, direct::MAX_OUTPUT).unwrap();
    b.persist(&file.0).unwrap();
    assert!(matches!(price(file.0.clone(),&node,513),Err(e) if e==LIMIT));
    let (_, capped) = price_capped(file.0.clone(), &node, 513, 768).unwrap();
    assert_eq!(
        capped.unwrap().amount,
        example().cost(513 + 1024, 768).unwrap()
    );
    let (notice, plan) = price(file.0.clone(), &node, 512).unwrap();
    assert!(notice.contains(&money(b.limit)));
    let held = plan.unwrap().reserve("act").unwrap();
    assert!(matches!(price(file.0.clone(),&node,1),Err(e) if e==LIMIT));
    held.settle((90, 40)).unwrap();
    assert!(price(file.0.clone(), &node, 1).unwrap().1.is_some());
    node.config["model"] = serde_json::json!("other");
    assert!(matches!(price(file.0.clone(),&node,1),Err(e) if e==MISSING));
    node.config["model"] = serde_json::json!("example");
    node.config["provider"] = serde_json::json!("xai-api");
    assert!(matches!(price(file.0.clone(),&node,1),Err(e) if e==MISSING));
}
