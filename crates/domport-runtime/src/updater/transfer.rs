use super::{Error, Host, Job, Outcome, Phase, Progress, Result, channel, partial::Partial};
use crate::versions::{self, Expected, InstallMode};
use reqwest::{Client, Response, StatusCode, header};
use tokio::sync::watch;

const CHANNEL_LIMIT: u64 = 32 << 10;
const CHANNEL_TYPE: &str = "application/vnd.domport.channel";
const PACKAGE_TYPE: &str = "application/vnd.domport.package";

fn transport(host: &Host) -> Result<Client> {
    let mut client = Client::builder()
        .https_only(true)
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .retry(reqwest::retry::never())
        .no_gzip()
        .no_brotli()
        .no_deflate()
        .no_zstd()
        .timeout(host.options.request_timeout);
    if let Some(pem) = &host.options.loopback_ca {
        let ca = reqwest::Certificate::from_pem(pem).map_err(|_| Error::Configuration)?;
        client = client.add_root_certificate(ca);
    }
    client.build().map_err(|_| Error::Configuration)
}

pub(super) async fn run(
    host: &Host,
    job: &Job,
    mut cancel: watch::Receiver<bool>,
) -> Result<Outcome> {
    let client = transport(host)?;
    let mut partial = Partial::open(host)?;
    let options = &host.options;
    for attempt in 1..=options.attempts {
        *job.progress.lock().unwrap() = Progress {
            attempt,
            ..Default::default()
        };
        let result = tokio::select! {
            biased;
            _ = cancel.changed() => return Err(Error::Cancelled),
            result = check(&client, host, job, &mut partial) => result,
        };
        match result {
            Err(Error::Network | Error::Http(408 | 500..=599)) if attempt < options.attempts => {
                job.progress.lock().unwrap().phase = Phase::Backoff;
                tokio::select! {
                    _ = cancel.changed() => return Err(Error::Cancelled),
                    _ = tokio::time::sleep(options.retry_delay * (1 << (attempt-1))) => (),
                }
            }
            result => return result,
        }
    }
    Err(Error::Configuration)
}

fn field(response: &Response, name: header::HeaderName) -> Result<&str> {
    let mut values = response.headers().get_all(name).iter();
    let value = values.next().ok_or(Error::Protocol)?;
    if values.next().is_some() {
        return Err(Error::Protocol);
    }
    value.to_str().map_err(|_| Error::Protocol)
}

fn length(response: &Response, mime: &str) -> Result<u64> {
    if field(response, header::CONTENT_TYPE)? != mime
        || response.headers().contains_key(header::CONTENT_ENCODING)
        || response.headers().contains_key(header::TRANSFER_ENCODING)
    {
        return Err(Error::Protocol);
    }
    field(response, header::CONTENT_LENGTH)?
        .parse()
        .map_err(|_| Error::Protocol)
}

async fn check(client: &Client, host: &Host, job: &Job, partial: &mut Partial) -> Result<Outcome> {
    let store = &host.store;
    let config = store.registration();
    let url = format!(
        "{}/v1/apps/{}/channels/{}.dpc",
        host.options.endpoint, config.app, config.channel
    );
    let mut request = client.get(url).header(header::ACCEPT_ENCODING, "identity");
    let mut cached = host.validated.lock().unwrap().clone();
    if let Some(previous) = &cached {
        if previous.local(store)? {
            request = request.header(header::IF_NONE_MATCH, &previous.etag);
        } else {
            cached = None;
        }
    }
    let mut response = request.send().await.map_err(|_| Error::Network)?;
    match response.status() {
        StatusCode::NOT_MODIFIED => {
            let cached = cached.ok_or(Error::Protocol)?;
            if field(&response, header::ETAG)? != cached.etag || !cached.local(store)? {
                return Err(Error::Protocol);
            }
            return Ok(Outcome::NotModified(cached.expected.version));
        }
        StatusCode::OK => (),
        status => return Err(Error::Http(status.as_u16())),
    }
    let size = length(&response, CHANNEL_TYPE)?;
    if !(72..=CHANNEL_LIMIT).contains(&size)
        || response.headers().contains_key(header::CONTENT_RANGE)
    {
        return Err(Error::Protocol);
    }
    let mut bytes = Vec::with_capacity(size as usize);
    while let Some(chunk) = response.chunk().await.map_err(|_| Error::Network)? {
        if bytes.len() + chunk.len() > size as usize {
            return Err(Error::Protocol);
        }
        bytes.extend_from_slice(&chunk);
    }
    if bytes.len() != size as usize {
        return Err(Error::Network);
    }
    let channel = channel::decode(&bytes, store)?;
    let verified = channel.verified.clone();
    if field(&response, header::ETAG)? != verified.etag {
        return Err(Error::Protocol);
    }
    let expected = &verified.expected;
    let outcome = if verified.local(store)? {
        Outcome::Current(expected.version)
    } else {
        channel.may_download(store)?;
        download(client, host, job, partial, expected).await?;
        job.progress.lock().unwrap().phase = Phase::Installing;
        let mode = InstallMode::Staged {
            expected: expected.clone(),
            approval: channel.approval,
        };
        let result = store.install_observed(partial.reader()?, mode, |_| {
            if *job.cancel.borrow() {
                Err(versions::Error::Cancelled)
            } else {
                Ok(())
            }
        });
        match result {
            Ok(release) => Outcome::Staged(release),
            Err(error) => {
                if !matches!(error, versions::Error::Busy | versions::Error::Cancelled) {
                    partial.clear()?;
                }
                return Err(error.into());
            }
        }
    };
    // Once the catalog commits, cleanup cannot turn success into failure.
    // A leftover partial is inert and a future check revalidates the store.
    let _ = partial.clear();
    *host.validated.lock().unwrap() = Some(verified);
    Ok(outcome)
}

async fn download(
    client: &Client,
    host: &Host,
    job: &Job,
    partial: &mut Partial,
    release: &Expected,
) -> Result<()> {
    let mut received = partial.resume(release)?;
    let total = release.size;
    {
        let mut progress = job.progress.lock().unwrap();
        progress.phase = Phase::Downloading;
        progress.total = total;
        progress.received = received;
        progress.resumed_from = received;
    }
    if received == total {
        return Ok(());
    }
    let url = format!(
        "{}/v1/releases/{}.dpk",
        host.options.endpoint, release.digest
    );
    let etag = format!("\"{}\"", release.digest);
    let mut request = client.get(url).header(header::ACCEPT_ENCODING, "identity");
    if received > 0 {
        request = request
            .header(header::RANGE, format!("bytes={received}-"))
            .header(header::IF_RANGE, &etag);
    }
    let mut response = request.send().await.map_err(|_| Error::Network)?;
    match response.status() {
        StatusCode::OK => {
            if response.headers().contains_key(header::CONTENT_RANGE) {
                return Err(Error::Protocol);
            }
            if received > 0 {
                partial.reset(release)?;
                received = 0;
                let mut progress = job.progress.lock().unwrap();
                progress.received = 0;
                progress.resumed_from = 0;
            }
        }
        StatusCode::PARTIAL_CONTENT => {
            if received == 0
                || field(&response, header::CONTENT_RANGE)?
                    != format!("bytes {received}-{}/{total}", total - 1)
            {
                return Err(Error::Protocol);
            }
        }
        status => return Err(Error::Http(status.as_u16())),
    }
    if field(&response, header::ETAG)? != etag
        || length(&response, PACKAGE_TYPE)? != total - received
    {
        return Err(Error::Protocol);
    }
    while let Some(chunk) = response.chunk().await.map_err(|_| Error::Network)? {
        if *job.cancel.borrow() {
            return Err(Error::Cancelled);
        }
        received += chunk.len() as u64;
        if received > total {
            return Err(Error::Protocol);
        }
        partial.append(&chunk)?;
        job.progress.lock().unwrap().received = received;
    }
    if received != total {
        return Err(Error::Network);
    }
    Ok(())
}
