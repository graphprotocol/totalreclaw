### Fixed

- Before each save, the server checks that the record names the account that sends it.
- At the start, the account address must be a real account address. When the credentials file holds the signing key's own address there, the server looks the account up.
- When the address cannot be looked up, the server now starts without an account, says why and tries again, instead of exiting.
