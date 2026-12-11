fn main() {
    println!("cargo:rerun-if-env-changed=DARTBIN_PI_RUNTIME_PUBLIC_KEY");
    println!("cargo:rerun-if-env-changed=PI_AGENT_DESKTOP_UPDATER_PUBLIC_KEY");
    tauri_build::build()
}
