import * as assert from "assert";
import { readLocalAddress } from "../../services/localAddress";

// TUNNEL-115: the port that is served is the one that was typed, or nothing is.

suite("Reading a typed port or address (TUNNEL-115)", () => {
  function assertRead(cases: ReadonlyArray<readonly [string, number | string]>): void {
    for (const [typed, expected] of cases) {
      assert.strictEqual(readLocalAddress(typed), expected, JSON.stringify(typed));
    }
  }

  function assertRefused(texts: readonly string[]): void {
    for (const typed of texts) {
      assert.strictEqual(readLocalAddress(typed), undefined, JSON.stringify(typed));
    }
  }

  test("a whole number is a port on this computer", () => {
    assertRead([
      ["1", 1],
      ["80", 80],
      ["8080", 8080],
      ["65535", 65535],
      ["  3000  ", 3000],
    ]);
  });

  test("a number that is no port is refused", () => {
    assertRefused(["0", "65536", "99999999999999999999", "-1", "+80", "80.0", "1e3", "0x50", "8 080"]);
  });

  test("an address with a scheme is used as typed", () => {
    assertRead([
      ["http://localhost:8080", "http://localhost:8080"],
      ["https://localhost", "https://localhost"],
      ["http://127.0.0.1:3000/admin?x=1", "http://127.0.0.1:3000/admin?x=1"],
      ["HTTP://localhost:8080", "HTTP://localhost:8080"],
      ["tcp://localhost:22", "tcp://localhost:22"],
      ["http://localhost:5173/@vite/client", "http://localhost:5173/@vite/client"],
      [" http://localhost:8080 ", "http://localhost:8080"],
    ]);
  });

  test("an address with a scheme that cannot be parsed is refused", () => {
    assertRefused(["http://", "http://localhost:65536", "http://local host:80", "http://[::1:3000"]);
  });

  test("host:port gets http:// in front of it, and the port typed is the port served", () => {
    assertRead([
      ["127.0.0.1:8080", "http://127.0.0.1:8080"],
      ["192.168.1.5:3000", "http://192.168.1.5:3000"],
      ["localhost:8080", "http://localhost:8080"],
      ["localhost:80", "http://localhost:80"],
      ["[::1]:3000", "http://[::1]:3000"],
      ["my-machine.local:5000/app/", "http://my-machine.local:5000/app/"],
      ["localhost:3000/", "http://localhost:3000/"],
      [" localhost:8080 ", "http://localhost:8080"],
    ]);
    assert.strictEqual(new URL(readLocalAddress("127.0.0.1:8080") as string).port, "8080");
  });

  test("text that only starts with a port or a number is refused", () => {
    assertRefused(["22/tcp", "3000abc", "8080/admin", "127.0.0.1", "192.168.1.5", "3000 and more"]);
  });

  test("host:port is refused when a part of it is not one", () => {
    assertRefused([
      // A host of digits only would be read as an IPv4 address
      "8080:80",
      "localhost:0",
      "localhost:65536",
      "localhost:",
      ":8080",
      "localhost:80abc",
      "localhost:8080?x=1",
      "localhost:8080#top",
      "local host:8080",
      "localhost\\x:8080",
      "[nonsense]:3000",
      "::1:3000",
      "300.300.300.300:80",
    ]);
  });

  test("other forms are refused", () => {
    assertRefused(["", "   ", "localhost", "unix:/var/run/app.sock", "//localhost:8080", "/var/www", "C:\\site"]);
  });

  test("an @ without a scheme and // before it is refused, also when it is in the path", () => {
    assertRefused(["localhost:5173/@vite/client", "user@localhost:8080", "made-up:pass@localhost:8080"]);
  });
});

// TUNNEL-117: "/", "?", "#" or "\" in a password ends the host part, so what was typed as a user
// name and a password is read as a host and a path, and nothing knows there is a password. All
// passwords are made up.
suite("Typed addresses with an @ after the host part (TUNNEL-117)", () => {
  function assertRefused(texts: readonly string[]): void {
    for (const typed of texts) {
      assert.strictEqual(readLocalAddress(typed), undefined, JSON.stringify(typed));
    }
  }

  test("a slash after digits in a password is refused", () => {
    assertRefused(["http://user:12/34@localhost"]);
  });

  test("a #, ? or backslash after digits in a password is refused", () => {
    assertRefused(["http://user:12#34@localhost", "http://user:12?34@localhost", "http://user:12\\34@localhost"]);
  });

  test("a password that begins with a slash is refused", () => {
    assertRefused(["http://user:/made-up@localhost:8080", "tcp://user:/made-up@localhost:8080"]);
  });

  test("a password that begins with ?, # or a backslash is refused", () => {
    assertRefused([
      "http://user:?made/up@localhost",
      "http://user:#made/up@localhost",
      "http://user:\\made/up@localhost",
    ]);
  });

  test("a password that ends with ?, # or a backslash is refused", () => {
    assertRefused(["http://user:12?@localhost", "http://user:12#@localhost", "http://user:12\\@localhost"]);
  });

  test("a user name behind more slashes than two is refused", () => {
    assertRefused([
      "tcp:////user:made-up@localhost:22",
      "tcp:///user:made-up@localhost:22",
      "ssh:////user:made-up@localhost:22",
    ]);
  });

  test("an @ directly behind a slash of the path is accepted", () => {
    const address = "http://localhost:5173/@vite/client";
    assert.strictEqual(readLocalAddress(address), address);
  });

  test("a user name and password before the host are accepted", () => {
    const address = "http://user:made-up@localhost:8080";
    assert.strictEqual(readLocalAddress(address), address);
  });

  test("the ordinary forms of a port and an address are accepted", () => {
    assert.strictEqual(readLocalAddress("http://localhost:8080/path"), "http://localhost:8080/path");
    assert.strictEqual(readLocalAddress("8080"), 8080);
    assert.strictEqual(readLocalAddress("localhost:8080"), "http://localhost:8080");
    assert.strictEqual(readLocalAddress("[::1]:8080"), "http://[::1]:8080");
  });
});
