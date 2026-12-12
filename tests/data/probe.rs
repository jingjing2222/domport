mod cases;
fn main() -> domport_runtime::contract::PortResult<()> {
    let config = std::fs::read_to_string(std::env::args().nth(1).unwrap()).unwrap();
    cases::run(&config)
}
