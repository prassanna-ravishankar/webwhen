"""Records pydantic HttpUrl answers (str() or the error) for synthetic inputs into url-corpus.json.

Run from backend/ on prod's Python (3.11, backend/Dockerfile):
  UV_PROJECT_ENVIRONMENT=/tmp/venv311 uv run --python 3.11 python ../cloudflare/webwhen/test/fixtures/make_url_corpus.py
"""

import json
from pathlib import Path

from pydantic import BaseModel, HttpUrl, ValidationError


class M(BaseModel):
    url: HttpUrl


INPUTS = [
    "https://example.com", "https://example.com/", "HTTPS://EXAMPLE.COM/Path?Q=1#F", "http://example.com:80/a",
    "https://example.com:443/a", "https://example.com:8443/a", "https://user:pass@example.com/", "https://example.com/a b",
    "https://example.com/a%20b", "https://example.com/../a/./b", "https://example.com?x", "https://example.com#frag",
    "https://bücher.example/", "https://xn--bcher-kva.example/", "https://1.2.3.4/", "https://[::1]/", "https://0x7f.1/",
    "https://example.com.", "https://exa_mple.com/", "https://-example.com/", "https://example..com/",
    "ftp://example.com/", "example.com", "//example.com", "/path", "", " ", "https://", "https:///path", "http:example.com",
    "https://example.com:99999/", "https://example.com:-1/", "https://[::1/", "https://1.2.3.256/", "https://exa mple.com/",
    "https://exa<mple.com/", "https://example.com/\x00", " https://example.com/ ", "https://example.com/\n",
    "https://example.com/" + "a" * 2100, "https://" + "a" * 64 + ".com/", "https://localhost/", "https://example.com/ü",
    "https://example.com/?q=ü", "https:\\\\example.com\\a", "https://example.com:/a", "https://@example.com/",
    "javascript:alert(1)", "mailto:a@b.com", "https://example.com/%zz", "https://EXAMPLE.com/%7e",
    "https://example.com:65535/", "https://example.com:65536/", "https://example.com:8a/", "https://[1:2:3]/",
    "https://[::1]:8080/x", "https://256.1.1.1/", "https://1.2.3.4.5/", "https://1.2.3/", "https://999999999999/",
    "https://a.b.c.0x100000000/", "https://exa%20mple.com/", "https://ex%41mple.com/", "https://exa|mple.com/",
    "https://a@b@example.com/", "https://user@/", "https://:80/", "https://example.com:80:80/", "https:example.com",
    "HTTP://Example.COM", "https://example.com/path#a b", "https://\u00e9xample.com/", "https://ex\tample.com/",
    "\thttps://example.com/", "https://example.com\x7f/", "ws://example.com/", "file:///etc/passwd",
    "https://example.com/\u2028", "https://xn--zz.com/", "https://ÄÖÜ.de/", "https://example.com/" + "a" * 2063,
    "https://example.com/" + "a" * 2064,
    "https://xn--4ca0bs.de/", "https://xn--xample-9ua.com/", "https://XN--BCHER-KVA.example/", "https://xn--abc.com/",
    "https://xn--.com/", "https://xn--a-ecp.ru/", "https://xn--80ak6aa92e.com/", "https://xn--ls8h.la/", "https://xn--zca.com/",
    "https://xn--55qx5d.cn/", "https://xn--fiqs8s/", "https://xn--1234.com/", "https://xn--e1afmkfd.xn--p1ai/",
    # length counts UTF-8 bytes
    "https://example.com/" + "a" * 2062 + "\u00fc", "https://example.com/" + "\u00fc" * 1100, "https://example.com/" + "a" * 2061 + "\u00fc",
    # hosts the runtime's UTS46 maps away or misjudges
    "https://\u2061.com/", "https://\uffa0.com/", "https://\u3164.com/", "https://\u1160.com/", "https://\u2132.com/",
    "https://xn--a-0hc.com/", "https://xn--x1b4256j.com/", "https://xn--tvg8126c.com/", "https://xn--09d.com/", "https://b\u00fccher.de/",
    "https://%C3%BC.de/", "https://\u00ad/", "ftp://xn--zz.com/",
    # ^ and friends in the path, query and fragment
    "https://example.com/a^b", "http://example.com/^/x?q=^#^", "https://example.com/a%5Eb^",
    # host errors beside a bad port; percent-encoded hosts
    "https://a b:x/", "https://1.2.3.256:x/", "https://[::1]x/", "https://[::1]]/", "https://a.0x:z/", "https://%2e00/", "https://a.%30x/",
    "https://example.com:99999/", "https://example.com:x/", "https://:80/",
    # non-special schemes
    "foo://a b/", "mailto://x y", "foo://@/", "foo://[/", "foo://x:y/", "foo://ok/", "foo:bar",
    # ^ beside a bare ? or #, in userinfo, beside the private-use sentinel
    "https://example.com/a^?", "https://example.com/a^?#x", "https://example.com/p?^#", "https://u^@example.com/x?", "https://example.com/a^#",
    "http://a/%EE%80\t%80^", "http://a/%EE%80\n%80^x", "http://a/%EE\r%80%80/^",
    "https://example.com/a^\uf8ff", "https://example.com/a^%ef%a3%bf", "https://example.com/a^\ue000%EE%80%81", "https://example.com/^/^?^#^",
]


def answer(v):
    try:
        return {"url": str(M(url=v).url)}
    except ValidationError as e:
        err = e.errors()[0]
        return {"type": err["type"], "msg": err["msg"], "ctx": {k: v for k, v in err.get("ctx", {}).items()}}


out = [{"input": v, **answer(v)} for v in INPUTS]
Path(__file__).with_name("url-corpus.json").write_text(json.dumps(out, indent=1, ensure_ascii=False) + "\n")
print(len(out), "inputs,", sum("url" in o for o in out), "valid")
