#!/usr/bin/env python3
"""Validate config/services.json. Prints "config OK" or one line per problem and exits 1."""
import ipaddress
import json
import re
import sys

LEVELS = {"debug", "info", "warning", "error"}
NAME = re.compile(r"^[a-z][a-z0-9-]*$")


def is_int(value):
    return isinstance(value, int) and not isinstance(value, bool)


def problems(cfg):
    if cfg.get("version") != 3:
        yield "version must be 3"
    if cfg.get("log_level") not in LEVELS:
        yield f"log_level must be one of {sorted(LEVELS)}"
    cache = cfg.get("cache", {})
    if not isinstance(cache.get("enabled"), bool):
        yield "cache.enabled must be true or false"
    if not is_int(cache.get("size_mb")) or not 16 <= cache["size_mb"] <= 4096:
        yield "cache.size_mb must be an integer from 16 to 4096"
    if not is_int(cache.get("ttl_seconds")) or not 1 <= cache["ttl_seconds"] <= 3600:
        yield "cache.ttl_seconds must be an integer from 1 to 3600"
    seen = set()
    for index, up in enumerate(cfg.get("upstreams", [])):
        where = f"upstreams[{index}]"
        if set(up) != {"name", "host", "port", "tls"}:
            yield f"{where} must have exactly name, host, port and tls"
            continue
        if not isinstance(up["name"], str) or not NAME.match(up["name"]):
            yield f"{where}.name must be lowercase letters, digits and dashes"
        elif up["name"] in seen:
            yield f"{where}.name {up['name']!r} is used twice"
        seen.add(up["name"])
        try:
            ipaddress.IPv4Address(up["host"])
        except (ipaddress.AddressValueError, TypeError):
            yield f"{where}.host must be an IPv4 address"
        if not is_int(up["port"]) or not 1 <= up["port"] <= 65535:
            yield f"{where}.port must be an integer from 1 to 65535"
        if not isinstance(up["tls"], bool):
            yield f"{where}.tls must be true or false"
    envs = cfg.get("environments", {})
    if set(envs) != {"staging", "production"}:
        yield "environments must be exactly staging and production"
    for env, settings in envs.items():
        if not is_int(settings.get("workers")) or not 1 <= settings["workers"] <= 64:
            yield f"environments.{env}.workers must be an integer from 1 to 64"
        if "log_level" in settings and settings["log_level"] not in LEVELS:
            yield f"environments.{env}.log_level must be one of {sorted(LEVELS)}"
        extra = set(settings) - {"workers", "log_level"}
        if extra:
            yield f"environments.{env} has unknown keys {sorted(extra)}"


def main(path):
    try:
        with open(path) as f:
            cfg = json.load(f)
    except (OSError, ValueError) as error:
        print(f"cannot read {path}: {error}")
        return 1
    found = list(problems(cfg))
    for problem in found:
        print(problem)
    if found:
        return 1
    print("config OK")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1] if len(sys.argv) > 1 else "config/services.json"))
