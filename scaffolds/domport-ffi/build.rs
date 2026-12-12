use std::{env, path::PathBuf};

fn main() {
    let header = "../../contracts/include/domport.h";
    println!("cargo:rerun-if-changed={header}");
    bindgen::Builder::default()
        .header(header)
        .allowlist_type("Dp.*")
        .allowlist_var("DP_.*")
        .allowlist_function("dp_.*")
        .derive_default(true)
        .generate_comments(true)
        .generate()
        .expect("generate the host ABI from domport.h")
        .write_to_file(PathBuf::from(env::var_os("OUT_DIR").unwrap()).join("abi.rs"))
        .unwrap();
}
