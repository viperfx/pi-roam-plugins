//! Tests only. Deliberately bind the Iroh relay to loopback, without public discovery.
use anyhow::{Context, Result};
use iroh_relay::server::{RelayConfig, Server, ServerConfig};
use std::net::Ipv4Addr;

#[tokio::main(worker_threads = 2)]
async fn main() -> Result<()> {
    let mut config = ServerConfig::default();
    config.relay = Some(RelayConfig::new((Ipv4Addr::LOCALHOST, 0)));
    let server = Server::spawn(config).await?;
    println!(
        "http://{}",
        server.http_addr().context("relay has no listener")?
    );
    // The test runner closes this pipe on exit. Never leave a relay running.
    let mut line = String::new();
    std::io::stdin().read_line(&mut line)?;
    server.shutdown().await?;
    Ok(())
}
