use std::{env, path::PathBuf};

use anyhow::{Context, Result};
use termarc_storage::Store;

#[tokio::main]
async fn main() -> Result<()> {
    let mut args = env::args_os().skip(1);
    let database = PathBuf::from(args.next().context("database path is required")?);
    let writer = args
        .next()
        .context("writer label is required")?
        .to_string_lossy()
        .into_owned();
    let count: u32 = args
        .next()
        .context("event count is required")?
        .to_string_lossy()
        .parse()
        .context("event count must be an integer")?;

    let store = Store::open_writable(database).await?;
    store.migrate().await?;
    for sequence in 0..count {
        store
            .write_probe_event(&format!("{writer}-{sequence}"), &writer)
            .await?;
    }
    println!("{writer}: wrote {count} audit rows");
    Ok(())
}
