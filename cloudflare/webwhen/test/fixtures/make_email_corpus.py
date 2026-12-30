"""Records pydantic EmailStr answers for synthetic inputs into email-corpus.json.

Run from backend/: uv run python ../cloudflare/webwhen/test/fixtures/make_email_corpus.py
"""

import json
from pathlib import Path

from pydantic import BaseModel, EmailStr, ValidationError


class M(BaseModel):
    email: EmailStr


INPUTS = [
    "a@example.com", "New.Person@Example.COM", "a b@c.com", "a@@b.com", "a@b.com,c@d.com",
    "a..b@c.com", ".a@c.com", "a.@c.com", "a@-b.com", "a@b-.com", "a@b_c.com", "a@b..com",
    "a@.b.com", "a@b.com.", "a@b.-c.com", "a@ab--c.com", "a\t@b.com",
    "a(b)@c.com", "a<b@c.com", "a>b@c.com", "a,b@c.com", "a;b@c.com", "a[b]@c.com", "a\\b@c.com",
    "a'b@c.com", "a+tag@c.com", "a!#$%&*/=?^`{|}~@c.com", "a" * 64 + "@b.com", "a" * 65 + "@b.com",
    "a@" + "b" * 63 + ".com", "a@" + "b" * 64 + ".com", "a" * 300 + "@b.com", "x" * 2049,
    "a@" + ".".join(["b" * 60] * 5) + ".com", "a@b.com ", " a@b.com ", "a@b.com\n", "John <a@b.com>",
    "John Doe <a@b.com>", "<a@b.com>", "a@b", "a@b.c1", "a@b.123", "@b.com", "a@", "ab.com", "",
    " ", "a@b.test", "a@b.localhost", "a@local", "a@x.onion", "a@b.arpa", "a@b.invalid",
    "Info@Example.com", "POSTMASTER@b.com", "a@[1.2.3.4]", "a@b.com\x00", "a\x7f@b.com",
    "a@b\x01.com", "a@B.Com", "a@b.co.uk", "a-b_c.d@e-f.gh", "a@1.2.3.4", "a@b.c", "a@b.co-",
    "a@b c.com", "a@b,c.com", "a@b;c.com", "a@b/c.com", "a@b'c.com", "a@b!c.com",
    "Jo.hn <a@b.com>", "a@b.com>", "<a@b.com", "John <a@b.com> x", "a@b.com <c@d.com>",
    "<a@b.com\n>", "<\na@b.com>", "John <a@b.com\n>", "John <\na@b.com>", "a@b.com\x1c", "a@b.com\x1d",
    "a@b.com\x1e", "\x1fa@b.com", "<\x1ca@b.com>", "John\x1cDoe <a@b.com>", "\x1c<a@b.com>", "<a@b.com>\x1c",
    "John\x1c<a@b.com> x", "\x1c@\x1c", "a@[1.2.3]", "a@[foo]", "a@[]", "a@[IPv6:zz]", "a@[x:y]", "a@[x y:z]",
    "a@[01.2.3.4]", "a@" + ("b" * 63 + ".") * 3 + "b" * 60 + ".COM", "a@" + ("b" * 63 + ".") * 3 + "b" * 58 + ".COM",
    "a@" + ("b" * 63 + ".") * 3 + "b" * 60 + ".com", 'a@b"c.com', 'a@b.com"', "a@b'c\"d.com", 'a"b@c.com',
    "a'b\"c@d.com", 'John "<a@b.com>', '"John"<a@b.com> x', '"John" <a@b.com>', '"a"@b.com', '"a"x@b.com',
    "a@xn--a.ab--c.com", "a@xn--zz.com", "a@b.com\ufeff", "\ufeffa@b.com", "a@b.com\x85", "<a@b.com\x85>",
    "John\x85<a@b.com>", "é@b.com", "a@bücher.com", "a@b.com\u3000", "a@b.com\r",
]


def answer(v):
    try:
        return {"email": M(email=v).email}
    except ValidationError as e:
        err = e.errors()[0]
        return {"reason": err["ctx"]["reason"] if "ctx" in err else err["msg"]}


out = [{"input": v, **answer(v)} for v in INPUTS]
Path(__file__).with_name("email-corpus.json").write_text(json.dumps(out, indent=1, ensure_ascii=False) + "\n")
print(len(out), "inputs,", sum("email" in o for o in out), "valid")
