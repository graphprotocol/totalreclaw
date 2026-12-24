### Fixed

- `openclaw totalreclaw import` refuses a zip or another binary file and a UTF-16 file, and says why. It read them as lines of text before. A byte order mark no longer hides the format of a file.
