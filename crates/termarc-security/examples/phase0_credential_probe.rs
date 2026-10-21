use std::io::{self, Read};

use anyhow::{Context, Result, bail};
use termarc_security::{delete_secret, read_secret, store_secret};

fn main() -> Result<()> {
    let mut args = std::env::args().skip(1);
    let command = args.next().context("expected write, read, or delete")?;
    let reference = args.next().context("credential reference is required")?;

    match command.as_str() {
        "write" => {
            let mut secret = String::new();
            io::stdin().read_to_string(&mut secret)?;
            let secret = secret.trim_end_matches(['\r', '\n']);
            store_secret(&reference, secret)?;
            println!("stored");
        }
        "read" => println!("{}", read_secret(&reference)?),
        "delete" => {
            delete_secret(&reference)?;
            println!("deleted");
        }
        _ => bail!("expected write, read, or delete"),
    }

    Ok(())
}
