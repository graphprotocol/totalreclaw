### Changed

- A client that cannot confirm its contract says on the error that nothing was sent (`nothing_sent`), for every kind of write. `complete_forget` of a strict client checks the contract before it changes anything.
- A search of a strict client does not make stored vectors of another size again; those memories are found by their words.
