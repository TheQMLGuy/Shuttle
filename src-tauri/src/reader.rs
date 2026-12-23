// Shuttle's own PDF reader. Edge's built-in viewer is a sealed plugin: a page's scripts never see what you
// select in it, so the selection bar (Ask AI, To notes...) could not work on a paper. A PDF opened in the
// web pane goes to this reader instead: Mozilla's PDF.js draws it, with its text as real text, so selecting
// works as on any page.
//
// It lives at a private address of Shuttle's own, http://spoolpdf.localhost (a custom protocol: nothing on
// the network answers there):
//   /view?url=<pdf address>    the reader page (built by Vite as reader.html)
//   /assets/..., /pdfjs/...    its script, styles, PDF.js's worker, fonts and character maps
//   /file?url=<pdf address>    the PDF itself, fetched by Shuttle. The reader cannot fetch arxiv.org itself
//                              (another site), so Shuttle does, and only a PDF comes back: anything else is
//                              refused, so the address cannot be used to read other pages.
// A file Shuttle downloaded (file://) is read from Shuttle's downloads folder, and only from there.
use std::collections::HashMap;
use std::io::Read;
use std::time::Duration;
use tauri::http::{header, Request, Response, StatusCode};
use tauri::AppHandle;

pub const SCHEME: &str = "spoolpdf";
/// The reader's own address, as a page in a pane sees it (custom protocols are http://<name>.localhost on Windows).
pub const ORIGIN: &str = "http://spoolpdf.localhost";
const MAX_PDF: u64 = 200 * 1024 * 1024;
const CSP: &str = "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; worker-src 'self' blob:; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'none'";

/// The reader's address for a PDF.
pub fn view_url(pdf: &str) -> String {
    format!("{ORIGIN}/view?url={}", urlencode(pdf))
}

fn urlencode(s: &str) -> String {
    let mut out = String::with_capacity(s.len() * 3);
    for b in s.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => out.push(b as char),
            _ => out.push_str(&format!("%{b:02X}")),
        }
    }
    out
}

/// Addresses that are surely PDFs, so the web pane goes straight to the reader (no second download):
/// a path ending in .pdf, arXiv's /pdf/ pages, OpenReview's /pdf?id=. Other PDFs are caught when they load.
/// `#spool-native` opts out: that link opens Edge's own viewer.
pub fn is_pdf_address(url: &tauri::Url) -> bool {
    if url.fragment().is_some_and(|f| f.contains("spool-native")) {
        return false;
    }
    let path = url.path().to_ascii_lowercase();
    match url.scheme() {
        "http" | "https" => {
            let host = url.host_str().unwrap_or("").to_ascii_lowercase();
            path.ends_with(".pdf")
                || ((host == "arxiv.org" || host.ends_with(".arxiv.org")) && path.starts_with("/pdf/"))
                || (host == "openreview.net" && path == "/pdf")
        }
        "file" => path.ends_with(".pdf"),
        _ => false,
    }
}

fn reply(status: StatusCode, mime: &str, body: Vec<u8>) -> Response<Vec<u8>> {
    Response::builder()
        .status(status)
        .header(header::CONTENT_TYPE, mime)
        .header("Content-Security-Policy", CSP)
        .header("X-Content-Type-Options", "nosniff")
        .header(header::CACHE_CONTROL, "no-store")
        .body(body)
        .unwrap_or_else(|_| Response::new(Vec::new()))
}
fn fail(status: StatusCode, msg: &str) -> Response<Vec<u8>> {
    reply(status, "text/plain; charset=utf-8", msg.as_bytes().to_vec())
}

/// Every request to http://spoolpdf.localhost.
pub fn handle(app: &AppHandle, req: Request<Vec<u8>>) -> Response<Vec<u8>> {
    let full = req.uri().to_string();
    let url = match tauri::Url::parse(&full).or_else(|_| tauri::Url::parse(&format!("{ORIGIN}{full}"))) {
        Ok(u) => u,
        Err(_) => return fail(StatusCode::BAD_REQUEST, "bad address"),
    };
    let q: HashMap<String, String> = url.query_pairs().into_owned().collect();
    let path = url.path();
    match path {
        "/view" | "/view/" => asset(app, "reader.html"),
        "/file" => match q.get("url") {
            Some(u) => pdf(u),
            None => fail(StatusCode::BAD_REQUEST, "which PDF?"),
        },
        p if (p.starts_with("/assets/") || p.starts_with("/pdfjs/")) && !p.contains("..") => asset(app, &p[1..]),
        _ => fail(StatusCode::NOT_FOUND, "not here"),
    }
}

/// A file of the built page (embedded in Shuttle).
fn asset(app: &AppHandle, path: &str) -> Response<Vec<u8>> {
    match app.asset_resolver().get(path.to_string()) {
        // the resolver answers an unknown path with the app's index page; the reader asks for none it lacks
        Some(a) => reply(StatusCode::OK, &a.mime_type, a.bytes),
        None => fail(StatusCode::NOT_FOUND, "not in Shuttle"),
    }
}

/// A PDF's bytes, if the address gives a PDF.
fn pdf(address: &str) -> Response<Vec<u8>> {
    let bytes = match fetch(address) {
        Ok(b) => b,
        Err(e) => return fail(StatusCode::BAD_GATEWAY, &e),
    };
    // a PDF says so in its first bytes ("%PDF-", somewhere in the first 1024 by the standard)
    let head = &bytes[..bytes.len().min(1024)];
    if !head.windows(5).any(|w| w == b"%PDF-") {
        return fail(StatusCode::UNSUPPORTED_MEDIA_TYPE, "That address does not give a PDF (it may need you to sign in on the site).");
    }
    reply(StatusCode::OK, "application/pdf", bytes)
}

fn fetch(address: &str) -> Result<Vec<u8>, String> {
    let u = tauri::Url::parse(address).map_err(|_| "not an address".to_string())?;
    match u.scheme() {
        "file" => {
            // only a PDF in Shuttle's own downloads folder
            let p = u.to_file_path().map_err(|_| "not a file".to_string())?;
            let dir = crate::data::downloads_dir().canonicalize().map_err(|e| e.to_string())?;
            let real = p.canonicalize().map_err(|_| "That file is gone.".to_string())?;
            if !real.starts_with(&dir) || !real.extension().is_some_and(|e| e.eq_ignore_ascii_case("pdf")) {
                return Err("Shuttle only opens PDFs from its downloads folder here.".into());
            }
            std::fs::read(&real).map_err(|e| e.to_string())
        }
        "http" | "https" => {
            let agent = ureq::AgentBuilder::new()
                .timeout_connect(Duration::from_secs(15))
                .timeout_read(Duration::from_secs(60))
                .redirects(8)
                .user_agent("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36 Shuttle")
                .build();
            let r = agent.get(address).set("Accept", "application/pdf,*/*;q=0.8").call().map_err(|e| match e {
                ureq::Error::Status(code, _) => format!("The site answered {code}."),
                e => format!("Could not reach the site ({}).", e.kind()),
            })?;
            let mut out = Vec::new();
            r.into_reader().take(MAX_PDF).read_to_end(&mut out).map_err(|e| e.to_string())?;
            Ok(out)
        }
        _ => Err("Only web addresses and downloaded files.".into()),
    }
}

/// Register on the app builder: every webview (the panes) can open the reader.
pub fn register(builder: tauri::Builder<tauri::Wry>) -> tauri::Builder<tauri::Wry> {
    builder.register_asynchronous_uri_scheme_protocol(SCHEME, |ctx, req, responder| {
        let app = ctx.app_handle().clone();
        // a download can take a while: never on the thread that draws the window
        std::thread::spawn(move || responder.respond(handle(&app, req)));
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn pdf_addresses() {
        let yes = ["https://arxiv.org/pdf/2303.04488", "https://arxiv.org/pdf/2303.04488v2", "https://example.com/paper.PDF", "https://openreview.net/pdf?id=abc", "file:///C:/x/a.pdf"];
        let no = ["https://arxiv.org/abs/2303.04488", "https://example.com/pdf-guide", "https://arxiv.org/pdf/2303.04488#spool-native", "https://openreview.net/forum?id=abc"];
        for u in yes {
            assert!(is_pdf_address(&tauri::Url::parse(u).unwrap()), "{u}");
        }
        for u in no {
            assert!(!is_pdf_address(&tauri::Url::parse(u).unwrap()), "{u}");
        }
        assert_eq!(view_url("https://arxiv.org/pdf/1?a=b"), "http://spoolpdf.localhost/view?url=https%3A%2F%2Farxiv.org%2Fpdf%2F1%3Fa%3Db");
    }
}
