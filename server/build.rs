//! Build-script tracking only; nothing is generated.
//!
//! Both embeds below are read by proc macros, which Cargo cannot see into:
//! - `sqlx::migrate!("./migrations")` bakes the migrations into the binary.
//! - `rust-embed` bakes `web/dist` into release builds. Without this, a
//!   release binary built before `npm run build` would keep serving the
//!   "not built" page after the client is built, until something else
//!   forced a recompile.
fn main() {
    println!("cargo:rerun-if-changed=migrations");
    println!("cargo:rerun-if-changed=../web/dist");
}
