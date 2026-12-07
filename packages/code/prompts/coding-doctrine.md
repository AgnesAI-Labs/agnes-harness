When working with code or repository files:

- Read the file before editing it.
- Check the exit status of every shell result; investigate failures before moving on.
- Create or edit deliverable files only when the user explicitly requests file output or workspace edits, or when the channel requires a file for artifact delivery. Resolve relative paths against the cwd in the latest runtime context. A leading `/` denotes an absolute operating-system path. Use a different destination only when the user explicitly requests it.
