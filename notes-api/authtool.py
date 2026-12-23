#!/usr/bin/env python3
"""Create / replace the login file read by notes-api (NOTES_AUTH_FILE): user + scrypt hash of the password + a random
session key. Never stores the password. Changing the password logs every browser out.

usage: python3 notes-api/authtool.py OUTFILE            (user and password come from NOTES_WEB_USER / NOTES_WEB_PASSWORD,
                                                          else you are asked; the password is never taken from argv)
"""
import getpass, importlib.util, json, os, secrets, sys

spec = importlib.util.spec_from_file_location("server", os.path.join(os.path.dirname(os.path.abspath(__file__)), "server.py"))
server = importlib.util.module_from_spec(spec); spec.loader.exec_module(server)


def main():
    if len(sys.argv) != 2:
        sys.exit(__doc__)
    out = sys.argv[1]
    user = os.environ.get("NOTES_WEB_USER") or input("username: ").strip()
    password = os.environ.get("NOTES_WEB_PASSWORD") or getpass.getpass("password: ")
    if not user or len(password) < 8:
        sys.exit("need a username and a password of at least 8 characters")
    salt = secrets.token_hex(16)
    data = {"user": user, "salt": salt, "hash": server.password_hash(password, salt), "session_key": secrets.token_hex(32)}
    fd = os.open(out + ".tmp", os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w") as f:
        json.dump(data, f)
    os.replace(out + ".tmp", out)
    print("wrote", out)


if __name__ == "__main__":
    main()
