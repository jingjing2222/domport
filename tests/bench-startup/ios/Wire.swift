import Foundation
import Darwin

// A single loopback socket connects the UI test runner to this particular
// app launch. No shared files, screen overlays or hardware permissions.
typealias JSONRow = [String: Any]
enum ProbeError: Error { case transport, protocolError, preparation, deadline, display, input, lifecycle, memory }
func now() -> UInt64 { DispatchTime.now().uptimeNanoseconds }

// Each end is operated sequentially, with one outstanding transaction.
final class ProbeSocket: @unchecked Sendable {
    private let fd: Int32
    private init(_ file: Int32) throws {
        guard file >= 0 else { throw ProbeError.transport }
        fd = file
        var one: Int32 = 1
        var timeout = timeval(tv_sec: 80, tv_usec: 0)
        guard setsockopt(file, SOL_SOCKET, SO_NOSIGPIPE, &one, socklen_t(MemoryLayout<Int32>.size)) == 0,
              setsockopt(file, SOL_SOCKET, SO_RCVTIMEO, &timeout, socklen_t(MemoryLayout<timeval>.size)) == 0,
              setsockopt(file, SOL_SOCKET, SO_SNDTIMEO, &timeout, socklen_t(MemoryLayout<timeval>.size)) == 0 else {
            throw ProbeError.transport
        }
    }
    deinit { Darwin.close(fd) }

    static func open(port: UInt16 = 0) throws -> (ProbeSocket, UInt16) {
        let s = try ProbeSocket(socket(AF_INET, SOCK_STREAM, 0))
        var address = sockaddr_in()
        address.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
        address.sin_family = sa_family_t(AF_INET)
        address.sin_addr = in_addr(s_addr: inet_addr("127.0.0.1"))
        address.sin_port = port.bigEndian
        var size = socklen_t(address.sin_len)
        let ok = withUnsafeMutablePointer(to: &address) { pointer in
            pointer.withMemoryRebound(to: sockaddr.self, capacity: 1) { a in
                if port != 0 { return Darwin.connect(s.fd, a, size) == 0 }
                return Darwin.bind(s.fd, a, size) == 0 && Darwin.listen(s.fd, 1) == 0 &&
                    getsockname(s.fd, a, &size) == 0
            }
        }
        guard ok else { throw ProbeError.transport }
        return (s, UInt16(bigEndian: address.sin_port))
    }

    func acceptApp() throws -> ProbeSocket {
        try ProbeSocket(Darwin.accept(fd, nil, nil))
    }

    func send(_ row: JSONRow) throws {
        let body = try JSONSerialization.data(withJSONObject: row)
        guard body.count <= 64 * 1024 else { throw ProbeError.protocolError }
        var length = UInt32(body.count).bigEndian
        var message = withUnsafeBytes(of: &length) { Data($0) }
        message.append(body)
        try message.withUnsafeBytes { (buffer: UnsafeRawBufferPointer) in
            var offset = 0
            while offset < buffer.count {
                let written = Darwin.send(fd, buffer.baseAddress!.advanced(by: offset), buffer.count - offset, 0)
                if written < 0 && errno == EINTR { continue }
                guard written > 0 else { throw ProbeError.transport }
                offset += written
            }
        }
    }

    private func bytes(_ count: Int) throws -> Data {
        var bytes = Data(count: count)
        try bytes.withUnsafeMutableBytes { (buffer: UnsafeMutableRawBufferPointer) in
            var offset = 0
            while offset < buffer.count {
                let n = Darwin.recv(fd, buffer.baseAddress!.advanced(by: offset), buffer.count - offset, 0)
                if n < 0 && errno == EINTR { continue }
                guard n > 0 else { throw ProbeError.transport }
                offset += n
            }
        }
        return bytes
    }

    func receive() throws -> Data {
        let count = try bytes(4).reduce(0) { $0 * 256 + Int($1) }
        guard count > 0 && count <= 64 * 1024 else { throw ProbeError.protocolError }
        return try bytes(count)
    }

    func row() throws -> JSONRow {
        guard let result = try JSONSerialization.jsonObject(with: receive()) as? JSONRow else {
            throw ProbeError.protocolError
        }
        return result
    }
}
