"""Generates every secret/ID needed for the NiaBot + naheedopsv2 + Magento live setup."""

import secrets
import string

ALNUM_LOWER = string.ascii_lowercase + string.digits


def rand_alnum(n: int) -> str:
    return "".join(secrets.choice(ALNUM_LOWER) for _ in range(n))


flask_secret = secrets.token_hex(32)  # 64 hex chars
customer_secret = secrets.token_hex(32)  # 64 hex chars
handoff_secret = secrets.token_hex(32)  # 64 hex chars
reverb_app_id = str(secrets.randbelow(900000) + 100000)  # 6-digit numeric id
reverb_app_key = rand_alnum(20)  # public key (Pusher style, 20 chars)
reverb_app_secret = rand_alnum(40)  # private secret
db_pw_niabot = secrets.token_urlsafe(24)
db_pw_ops = secrets.token_urlsafe(24)

print("# ======== NiaBot .env ========")
print(f"FLASK_SECRET_KEY={flask_secret}")
print(f"CUSTOMER_TOKEN_SECRET={customer_secret}")
print(f"NIABOT_HANDOFF_SECRET={handoff_secret}")
print(f"REVERB_APP_ID={reverb_app_id}")
print(f"REVERB_APP_KEY={reverb_app_key}")
print(f"REVERB_APP_SECRET={reverb_app_secret}")
print(f"DB_PASSWORD={db_pw_niabot}      # for MySQL user niabot_live")
print()
print("# ======== naheedopsv2 .env ========")
print("# APP_KEY -> run: php artisan key:generate --force   (on the server)")
print(f"NIABOT_HANDOFF_SECRET={handoff_secret}")
print(f"REVERB_APP_ID={reverb_app_id}")
print(f"REVERB_APP_KEY={reverb_app_key}")
print(f"REVERB_APP_SECRET={reverb_app_secret}")
print(f"DB_PASSWORD={db_pw_ops}      # only if you create a new MySQL user for ops")
print()
print("# ======== Magento app/etc/env.php (add inside the returned array) ========")
print(
    f"    'niabot' => [\n        'customer_token_secret' => '{customer_secret}'\n    ],"
)
