#!/bin/sh
set -e
rustup target add wasm32-unknown-unknown
export RUSTFLAGS='--cfg getrandom_backend="wasm_js"'
cd /build/wasm-crate
cargo build --release --target wasm32-unknown-unknown
