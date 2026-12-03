# backup

Copies a directory into a dated archive and prunes old archives.

## Usage

```
python3 backup.py --source ~/notes --days 14
```

## Options

- `--source DIR`: directory to back up (required)
- `--dest DIR`: where backups are written (default: `./backup`)
- `--days N`: delete backups older than N days (default: 30)
- `--dry-run`: print what would be done, change nothing

## License

MIT
