use url::Url;

#[cfg(target_os = "android")]
mod android;

fn server(input: &str) -> Option<Url> {
    let raw = input.trim();
    if raw.chars().any(|c| c.is_whitespace() || c.is_control()) || raw.contains(['@', '\\']) {
        return None;
    }
    let url = Url::parse(raw).ok()?;
    (raw.to_ascii_lowercase().starts_with("https://")
        && url.scheme() == "https"
        && url.host().is_some()
        && url.port() != Some(0)
        && url.path() == "/"
        && url.query().is_none()
        && url.fragment().is_none())
    .then_some(url)
}

pub fn launcher(saved: &str, error: bool) -> String {
    // Only a parsed, serialized HTTPS origin may enter the HTML attribute.
    let origin = server(saved)
        .map(|s| s.origin().ascii_serialization())
        .unwrap_or_default();
    include_str!("connect.html")
        .replace(
            "SERVER_VALUE",
            &origin.replace('&', "&amp;").replace('"', "&quot;"),
        )
        .replace("ERROR_STATE", if error { "" } else { "hidden" })
}

pub fn connect(request: &str) -> Option<String> {
    let url = Url::parse(request).ok()?;
    if url.origin().ascii_serialization() != "https://connect.invalid" {
        return None;
    }
    let (_, value) = url.query_pairs().find(|(key, _)| key == "server")?;
    server(&value).map(Into::into)
}

pub fn allowed(base: &str, destination: &str) -> bool {
    let (Some(base), Ok(next)) = (server(base), Url::parse(destination)) else {
        return false;
    };
    next.scheme() == "https"
        && next.origin() == base.origin()
        && next.username().is_empty()
        && next.password().is_none()
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn form_and_navigation() {
        let base =
            connect("https://connect.invalid/?server=https%3A%2F%2FDEV.example%3A8443").unwrap();
        assert_eq!(base, "https://dev.example:8443/");
        assert!(allowed(&base, "https://dev.example:8443/session/1?q=x"));
        for url in [
            "https://dev.example",
            "https://dev.example.evil:8443/",
            "file:///etc",
            "javascript:void(0)",
            "http://dev.example:8443",
            "https://connect.invalid/",
        ] {
            assert!(!allowed(&base, url));
        }
        assert!(launcher(&base, false).contains("value=\"https://dev.example:8443\""));
    }
    #[test]
    fn rejects_invalid_addresses_and_untrusted_saved_values() {
        for input in [
            "",
            "http://example.org",
            "https://user:password@host",
            "https://host:0",
            "https://host/path",
            "https://host?key=value",
            "https://host#token",
            "\"><script>",
        ] {
            assert!(server(input).is_none());
            assert!(launcher(input, true).contains("value=\"\""));
        }
        assert!(connect("https://other.example/?server=https://host").is_none());
    }
}
