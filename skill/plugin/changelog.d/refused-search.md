### Fixed

- A search stops when the memory service refuses it, and sends no more requests at once than usual when a request fails.
- An answer that reports errors is no longer read as "nothing found".
- A search that the service refused is now an error. It no longer returns part of the memories.
