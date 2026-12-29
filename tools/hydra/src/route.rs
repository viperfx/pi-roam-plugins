//! The route tells Iroh *where to try*. Only the pinned endpoint ID identifies the parent.
use anyhow::{Context, Result, ensure};
use iroh::{
    Endpoint, EndpointAddr, EndpointId, RelayMode, RelayUrl, TransportAddr,
    address_lookup::{
        AddrFilter, AddressLookupBuilder, DnsAddressLookup, PkarrPublisher, PkarrResolver,
    },
    defaults::prod::default_relay_map,
    endpoint::{Builder, presets},
};
use std::net::SocketAddr;

#[derive(Clone, Debug)]
pub(crate) enum Route {
    // Legacy configurations (and explicitly local deployments) stay offline from n0.
    Direct(Option<SocketAddr>),
    Relayed {
        parent_home: Option<RelayUrl>,
        client_home: Option<RelayUrl>,
        rendezvous: bool,
    },
}

impl Route {
    pub(crate) fn parse(text: &str) -> Result<Self> {
        if let Ok(addr) = text.parse::<SocketAddr>() {
            ensure!(
                addr.port() != 0 && !addr.ip().is_unspecified(),
                "invalid direct address"
            );
            return Ok(Self::Direct(Some(addr)));
        }
        let (route, client_home) = match text.split_once(',') {
            None => (text, None),
            Some((route, home)) => {
                ensure!(
                    home.starts_with("https://"),
                    "expected an HTTPS client relay"
                );
                (route, Some(Self::origin(home)?))
            }
        };
        let (parent_home, rendezvous) = match route {
            "auto" => (None, true),
            "public" => (None, false),
            _ => match route.strip_prefix("auto+") {
                Some(url) => (Some(Self::origin(url)?), true),
                None => (Some(Self::origin(route)?), false),
            },
        };
        Ok(Self::Relayed {
            parent_home,
            client_home,
            rendezvous,
        })
    }

    fn origin(text: &str) -> Result<RelayUrl> {
        // Accept an origin, never userinfo, tokens, a path or a query. Plain HTTP is
        // only for a test relay bound on this machine.
        let origin = text
            .strip_prefix("https://")
            .or_else(|| text.strip_prefix("http://"))
            .context("expected an HTTPS relay origin, auto or a direct address")?;
        ensure!(
            origin.len() <= 259
                && origin
                    .bytes()
                    .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'.' | b'-' | b':'))
                && !origin.ends_with(':'),
            "invalid relay origin"
        );
        let (host, port) = origin
            .split_once(':')
            .map_or((origin, None), |(host, port)| (host, Some(port)));
        ensure!(
            port.is_none_or(|value| value.len() <= 5 && value.bytes().all(|c| c.is_ascii_digit())),
            "invalid relay port"
        );
        ensure!(
            host.len() <= 253
                && host.split('.').all(|label| !label.is_empty()
                    && label.len() <= 63
                    && !label.starts_with('-')
                    && !label.ends_with('-')),
            "invalid relay hostname"
        );
        let url: RelayUrl = text.parse()?;
        ensure!(
            url.host_str()
                .is_some_and(|parsed| parsed.eq_ignore_ascii_case(host))
                && url.port_or_known_default().is_some_and(|p| p > 0),
            "invalid relay host or port"
        );
        ensure!(
            url.scheme() == "https"
                || (origin.starts_with("127.0.0.1:") && url.host_str() == Some("127.0.0.1")),
            "relay requires HTTPS"
        );
        Ok(url)
    }

    pub(crate) fn parent(distribution: Option<&str>) -> Result<Self> {
        match distribution {
            None => Ok(Self::Direct(None)),
            Some(config) => {
                let field = config
                    .split_whitespace()
                    .next()
                    .context("missing Hydra route")?;
                ensure!(!field.contains(','), "client relay is not a parent setting");
                Self::parse(field)
            }
        }
    }

    pub(crate) fn destination(&self, id: EndpointId) -> EndpointAddr {
        let addr = EndpointAddr::new(id);
        match self {
            Self::Direct(Some(ip)) => addr.with_ip_addr(*ip),
            // Without rendezvous there is no public directory query. Try the
            // parent's configured relay, or the built-in n0 set if it can roam.
            Self::Relayed {
                rendezvous: false,
                parent_home: Some(url),
                ..
            } => addr.with_relay_url(url.clone()),
            Self::Relayed {
                rendezvous: false,
                parent_home: None,
                ..
            } => addr.with_addrs(
                default_relay_map()
                    .urls::<Vec<_>>()
                    .into_iter()
                    .map(TransportAddr::Relay),
            ),
            _ => addr,
        }
    }

    pub(crate) fn builder(&self, bind: &str, parent: bool) -> Result<Builder> {
        let base = Endpoint::builder(presets::Minimal);
        let builder = match self {
            Self::Direct(_) => base.relay_mode(RelayMode::Disabled),
            Self::Relayed {
                parent_home,
                client_home,
                rendezvous,
            } => {
                let home = if parent {
                    parent_home.as_ref()
                } else {
                    client_home.as_ref().or(parent_home.as_ref())
                };
                let base = base.relay_mode(match home {
                    Some(url) => RelayMode::custom([url.clone()]),
                    None => RelayMode::Default,
                });
                if *rendezvous {
                    discovery(
                        base,
                        parent,
                        PkarrPublisher::n0_dns(),
                        PkarrResolver::n0_dns(),
                        DnsAddressLookup::n0_dns(),
                    )
                } else {
                    base
                }
            }
        };
        if bind == "relay-only" {
            ensure!(
                !matches!(self, Self::Direct(_)),
                "relay-only needs a relay or auto"
            );
            return Ok(builder.clear_ip_transports());
        }
        let socket = bind.parse::<SocketAddr>()?;
        // Keep Iroh's optional second IP family for wildcard relay deployments.
        // Respect explicit interface/loopback restrictions and direct-only configs.
        let builder = if socket.ip().is_unspecified() && !matches!(self, Self::Direct(_)) {
            builder
        } else {
            builder.clear_ip_transports()
        };
        Ok(builder.bind_addr(socket)?)
    }
}

// Keep the two roles asymmetric: only the parent announces anything, and
// its signed record must not contain IP addresses. The test substitutes
// local Iroh DNS, pkarr and relay servers for the n0 infrastructure.
fn discovery(
    builder: Builder,
    parent: bool,
    publisher: impl AddressLookupBuilder,
    pkarr: impl AddressLookupBuilder,
    dns: impl AddressLookupBuilder,
) -> Builder {
    if parent {
        builder
            .addr_filter(AddrFilter::relay_only())
            .address_lookup(publisher)
    } else {
        builder.address_lookup(pkarr).address_lookup(dns)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use iroh::SecretKey;
    use iroh_relay::server::{RelayConfig, Server, ServerConfig};
    use std::{net::Ipv4Addr, time::Duration};
    use tokio::time::timeout;

    #[test]
    fn route_is_not_a_credential_or_a_shell_command() {
        for bad in [
            "http://example.org",
            "https://example.org/path",
            "https://user@host",
            "https://test?key=1",
            "https://host:0",
            "https://127.1",
            "https://not..valid",
            "https://host;exit",
            "0.0.0.0:0",
            "auto ",
        ] {
            assert!(Route::parse(bad).is_err());
        }
        let id = SecretKey::generate().public();
        let direct = Route::parse("192.0.2.1:7777").unwrap();
        assert_eq!(direct.destination(id).ip_addrs().count(), 1);
        assert!(direct.builder("relay-only", true).is_err());
        assert_eq!(
            Route::parse("https://relay.example:443")
                .unwrap()
                .destination(id)
                .relay_urls()
                .count(),
            1
        );
        assert_eq!(
            Route::parse("auto").unwrap().destination(id),
            EndpointAddr::new(id)
        );
    }

    #[test]
    fn rendezvous_and_relay_selection_are_independent() -> Result<()> {
        let id = SecretKey::generate().public();
        for (text, private, discovery) in [
            ("public", false, false),
            ("auto", false, true),
            ("https://p.example", true, false),
            ("auto+https://p.example", true, true),
        ] {
            let route = Route::parse(&format!("{text},https://client.example"))?;
            let Route::Relayed {
                ref parent_home,
                ref client_home,
                rendezvous,
            } = route
            else {
                panic!("missing relay")
            };
            assert_eq!(rendezvous, discovery);
            assert_eq!(parent_home.is_some(), private);
            assert_eq!(
                client_home.as_ref().unwrap().host_str(),
                Some("client.example")
            );
            let target = route.destination(id);
            assert_eq!(target.id, id);
            assert_eq!(
                target.relay_urls().count(),
                if discovery {
                    0
                } else if private {
                    1
                } else {
                    default_relay_map().urls::<Vec<_>>().len()
                }
            );
            assert!(
                target
                    .relay_urls()
                    .all(|url| url.host_str() != Some("client.example"))
            );
        }
        assert!(Route::parent(Some("public,https://client.example")).is_err());
        for bad in [
            "auto+",
            "public,",
            "auto,https://a.example,https://b.example",
            "auto,http://evil",
            "auto,https://me@relay.example",
        ] {
            assert!(Route::parse(bad).is_err());
        }
        Ok(())
    }

    #[tokio::test]
    async fn lookup_by_id_only_announces_the_parents_relay() -> Result<()> {
        use iroh::test_utils::DnsPkarrServer;
        use n0_future::StreamExt;
        let lookup = DnsPkarrServer::run().await?;
        let mut cfg = ServerConfig::default();
        cfg.relay = Some(RelayConfig::new((Ipv4Addr::LOCALHOST, 0)));
        let relay = Server::spawn(cfg).await?;
        let url: RelayUrl = format!("http://{}", relay.http_addr().unwrap()).parse()?;
        let builder = |parent| {
            discovery(
                Endpoint::builder(presets::Minimal)
                    .dns_resolver(lookup.dns_resolver())
                    .relay_mode(RelayMode::custom([url.clone()]))
                    .clear_ip_transports()
                    .bind_addr("127.0.0.1:0")
                    .unwrap(),
                parent,
                PkarrPublisher::builder(lookup.pkarr_url().clone()),
                PkarrResolver::builder(lookup.pkarr_url().clone()),
                DnsAddressLookup::builder("dns.iroh.test".into()),
            )
        };
        let parent = builder(true)
            .alpns(vec![crate::ALPN.to_vec()])
            .bind()
            .await?;
        let agent = builder(false).bind().await?;
        let wait = Duration::from_secs(15);
        timeout(wait, parent.online()).await?;
        lookup.on_endpoint(&parent.id(), wait).await?;
        let mut answers = agent.address_lookup()?.resolve(parent.id());
        let mut count = 0;
        while let Some(answer) = timeout(wait, answers.next()).await? {
            // The upstream fixture accepts signed pkarr PUTs but has no GET
            // route. DNS must still resolve even if the HTTP lookup fails.
            let item = match answer? {
                Ok(item) => item,
                Err(err) if err.to_string().contains("pkarr") => continue,
                Err(err) => return Err(err.into()),
            };
            let addr = item.into_endpoint_addr();
            assert_eq!(addr.id, parent.id());
            assert_eq!(addr.ip_addrs().count(), 0);
            assert_eq!(addr.relay_urls().next(), Some(&url));
            count += 1;
        }
        assert_eq!(count, 1, "missing DNS result for signed publication");
        let target = Route::parse("auto")?.destination(parent.id());
        let (client, server) = timeout(wait, async {
            tokio::join!(agent.connect(target, crate::ALPN), async {
                parent.accept().await.unwrap().await
            })
        })
        .await?;
        let (client, server) = (client?, server?);
        assert_eq!(client.remote_id(), parent.id());
        assert_eq!(server.remote_id(), agent.id());
        assert!(
            lookup
                .on_endpoint(&agent.id(), Duration::from_millis(100))
                .await
                .is_err()
        );
        client.close(0u32.into(), b"done");
        agent.close().await;
        parent.close().await;
        relay.shutdown().await?;
        Ok(())
    }

    #[tokio::test]
    async fn relay_bootstrap_upgrades_to_direct_without_redial() -> Result<()> {
        let mut cfg = ServerConfig::default();
        cfg.relay = Some(RelayConfig::new((Ipv4Addr::LOCALHOST, 0)));
        let relay = Server::spawn(cfg).await?;
        let route = Route::parse(&format!("http://{}", relay.http_addr().unwrap()))?;
        let parent = route
            .builder("127.0.0.1:0", true)?
            .alpns(vec![crate::ALPN.to_vec()])
            .bind()
            .await?;
        let agent = route.builder("127.0.0.1:0", false)?.bind().await?;
        timeout(Duration::from_secs(10), parent.online()).await?;
        let addr = route.destination(parent.id());
        assert_eq!(addr.ip_addrs().count(), 0);
        let (client, server) = timeout(Duration::from_secs(15), async {
            tokio::join!(agent.connect(addr, crate::ALPN), async {
                parent.accept().await.unwrap().await
            })
        })
        .await?;
        let (client, server) = (client?, server?);
        assert_eq!(client.remote_id(), parent.id());
        let mut paths = client.paths_stream();
        timeout(
            Duration::from_secs(15),
            paths.wait_any(|p| p.is_ip() && p.is_selected()),
        )
        .await?
        .context("no selected direct path")?;
        relay.shutdown().await?;
        let mut out = client.open_uni().await?;
        out.write_all(b"still connected").await?;
        out.finish()?;
        let mut input = timeout(Duration::from_secs(5), server.accept_uni()).await??;
        assert_eq!(input.read_to_end(64).await?, b"still connected");
        client.close(0u32.into(), b"done");
        agent.close().await;
        parent.close().await;
        Ok(())
    }
}
