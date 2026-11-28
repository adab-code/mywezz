FROM rust:1.100
RUN rustup target add wasm32-unknown-unknown
WORKDIR /build
COPY . .
WORKDIR /build/wasm-crate
ENV RUSTFLAGS='--cfg getrandom_backend="wasm_js"'
RUN cargo build --release --target wasm32-unknown-unknown
