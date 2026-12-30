import Reference

## The files a stylesheet in assets/ names, in `url()`, `image-set()` and
## `@import`, and the same stylesheet with those names swapped for hashed
## ones. Comments and other strings are left alone, and function names match
## in any case, as in CSS.
Stylesheet :: [].{

	## The paths `css` names, as written.
	named : Str -> List(Str)
	named = |css| {
		bytes = Str.to_utf8(css)
		spans(bytes).map(|span| text_of(bytes, span))
	}

	## The files below the client folder that `css`, the stylesheet at
	## `file` below it, names.
	references : Str, Str, Str -> List(Str)
	references = |css, file, client_url| {
		bytes = Str.to_utf8(css)
		spans(bytes).keep_oks(|span| Reference.resolve(file, text_of(bytes, span), client_url))
	}

	## `css`, the stylesheet at `file`, with each path that leads to a file in
	## `names` changed to lead to its hashed name instead. Anything else, like
	## `data:` or a file outside the client folder, stays as it is.
	rewrite : Str, Str, Str, List((Str, Str)) -> Str
	rewrite = |css, file, client_url, names| {
		if names.is_empty() {
			return css
		}
		Stylesheet.rewrite_with(css, file, client_url, first_wins_dict(names))
	}

	## Same as [rewrite], reusing a prebuilt lookup dictionary.
	rewrite_with : Str, Str, Str, Dict(Str, Str) -> Str
	rewrite_with = |css, file, client_url, lookup| {
		bytes = Str.to_utf8(css)
		found = spans(bytes)
		if found.is_empty() {
			return css
		}
		var $edits = []
		for span in found {
			raw = text_of(bytes, span)
			match Reference.resolve(file, raw, client_url) {
				Ok(target) =>
					match lookup.get(target) {
						Ok(hashed) => {
							$edits = $edits.append({ start: span.start, end: span.end, text: Reference.renamed(raw, hashed) })
						}
						Err(_) => {}
					}
				Err(_) => {}
			}
		}
		if $edits.is_empty() {
			css
		} else {
			Reference.apply(bytes, $edits)
		}
	}
}

first_wins_dict : List((Str, Str)) -> Dict(Str, Str)
first_wins_dict = |pairs| {
	var $dict = Dict.empty()
	var $i = pairs.len()
	while $i > 0 {
		$i = $i - 1
		match pairs.get($i) {
			Ok((key, value)) => {
				$dict = $dict.insert(key, value)
			}
			Err(_) => {}
		}
	}
	$dict
}

comment_start : List(U8)
comment_start = ['/', '*']

comment_end : List(U8)
comment_end = ['*', '/']

import_word : List(U8)
import_word = ['i', 'm', 'p', 'o', 'r', 't']

url_word : List(U8)
url_word = ['u', 'r', 'l']

image_set_word : List(U8)
image_set_word = ['i', 'm', 'a', 'g', 'e', '-', 's', 'e', 't']

webkit_image_set_word : List(U8)
webkit_image_set_word = ['-', 'w', 'e', 'b', 'k', 'i', 't', '-', 'i', 'm', 'a', 'g', 'e', '-', 's', 'e', 't']

Span : { start : U64, end : U64 }

text_of : List(U8), Span -> Str
text_of = |bytes, span| Str.from_utf8(bytes.sublist({ start: span.start, len: span.end - span.start })) ?? ""

## Where each path a stylesheet names starts and ends: the argument of
## `url()`, a string in `image-set()` or `-webkit-image-set()`, and the
## string of `@import`.
spans : List(U8) -> List(Span)
spans = |bytes| {
	var $found = []
	var $i = 0
	# How deep in parentheses the scan is, and the depth of the image-set()
	# it is in, whose strings name files.
	var $depth = 0
	var $image_set = Outside
	while $i < bytes.len() {
		byte = bytes.get($i) ?? 0
		if byte == '/' and at_bytes(bytes, $i, comment_start) {
			$i = after(bytes, $i + 2, comment_end)
		} else if byte == '"' or byte == '\'' {
			end = string_end(bytes, $i + 1, byte)
			match $image_set {
				Inside(_) => {
					$found = $found.append({ start: $i + 1, end })
				}
				Outside => {}
			}
			$i = end + 1
		} else if byte == '(' {
			$depth = $depth + 1
			$i = $i + 1
		} else if byte == ')' {
			match $image_set {
				Inside(level) if level == $depth => {
					$image_set = Outside
				}
				_ => {}
			}
			$depth = if ($depth > 0) $depth - 1 else 0
			$i = $i + 1
		} else if byte == '@' {
			name_end = name_end_at(bytes, $i + 1)
			if eq_ascii_lower(bytes, $i + 1, name_end, import_word) {
				start = skip_space(bytes, name_end)
				quote = bytes.get(start) ?? 0
				if quote == '"' or quote == '\'' {
					end = string_end(bytes, start + 1, quote)
					$found = $found.append({ start: start + 1, end })
					$i = end + 1
				} else {
					$i = name_end
				}
			} else {
				$i = name_end
			}
		} else if starts_name(byte) {
			name_end = name_end_at(bytes, $i)
			if bytes.get(name_end) == Ok('(') {
				$depth = $depth + 1
				if eq_ascii_lower(bytes, $i, name_end, url_word) {
					start = skip_space(bytes, name_end + 1)
					match bytes.get(start) {
						Ok(quote) if quote == '"' or quote == '\'' => {
							end = string_end(bytes, start + 1, quote)
							$found = $found.append({ start: start + 1, end })
							$i = end + 1
						}
						_ => {
							end = until(bytes, start, |b| b == ')' or is_space(b))
							$found = $found.append({ start, end })
							$i = end
						}
					}
				} else {
					if eq_ascii_lower(bytes, $i, name_end, image_set_word) or eq_ascii_lower(bytes, $i, name_end, webkit_image_set_word) {
						$image_set = Inside($depth)
					}
					$i = name_end + 1
				}
			} else {
				$i = name_end
			}
		} else {
			$i = $i + 1
		}
	}
	$found
}

at_bytes : List(U8), U64, List(U8) -> Bool
at_bytes = |bytes, i, needle| {
	n = needle.len()
	if n > bytes.len() or i > bytes.len() - n {
		False
	} else {
		var $j = 0
		var $ok = True
		while $ok and $j < n {
			if bytes.get(i + $j) != needle.get($j) {
				$ok = False
			}
			$j = $j + 1
		}
		$ok
	}
}

## The index just past the next `word` from `from`, or the end.
after : List(U8), U64, List(U8) -> U64
after = |bytes, from, word| {
	n = word.len()
	if n == 0 {
		from
	} else if n > bytes.len() {
		bytes.len()
	} else {
		limit = bytes.len() - n
		first = word.get(0)
		var $i = from
		var $found = False
		while !$found and $i <= limit {
			if bytes.get($i) == first and at_bytes(bytes, $i, word) {
				$found = True
			} else {
				$i = $i + 1
			}
		}
		if ($found) $i + n else bytes.len()
	}
}

ascii_lower : U8 -> U8
ascii_lower = |byte| if (byte >= 'A' and byte <= 'Z') byte + 32 else byte

## Whether `bytes[start..end]` equals `needle` (already ASCII lowercase)
## ignoring ASCII case.
eq_ascii_lower : List(U8), U64, U64, List(U8) -> Bool
eq_ascii_lower = |bytes, start, end, needle| {
	n = needle.len()
	if end < start or end - start != n {
		False
	} else {
		var $j = 0
		var $ok = True
		while $ok and $j < n {
			if Ok(ascii_lower(bytes.get(start + $j) ?? 0)) != needle.get($j) {
				$ok = False
			}
			$j = $j + 1
		}
		$ok
	}
}

## The index of the quote that ends a string, past backslash escapes.
string_end : List(U8), U64, U8 -> U64
string_end = |bytes, from, quote| {
	var $i = from
	while $i < bytes.len() and bytes.get($i) != Ok(quote) {
		$i = if (bytes.get($i) == Ok('\\')) $i + 2 else $i + 1
	}
	if ($i < bytes.len()) $i else bytes.len()
}

starts_name : U8 -> Bool
starts_name = |byte| (byte >= 'a' and byte <= 'z') or (byte >= 'A' and byte <= 'Z') or byte == '-' or byte == '_' or byte >= 0x80

name_end_at : List(U8), U64 -> U64
name_end_at = |bytes, from| until(bytes, from, |byte| !(starts_name(byte) or (byte >= '0' and byte <= '9')))

skip_space : List(U8), U64 -> U64
skip_space = |bytes, from| until(bytes, from, |byte| !is_space(byte))

until : List(U8), U64, (U8 -> Bool) -> U64
until = |bytes, from, stop| {
	var $i = from
	while $i < bytes.len() and !stop(bytes.get($i) ?? 0) {
		$i = $i + 1
	}
	$i
}

is_space : U8 -> Bool
is_space = |byte| byte == ' ' or byte == '\n' or byte == '\t' or byte == '\r' or byte == 12

sample_names = [("fonts/a.woff2", "fonts/a.11.woff2"), ("img/b.png", "img/b.22.png"), ("css/base.css", "css/base.33.css")]

rewritten : Str -> Str
rewritten = |css| Stylesheet.rewrite(css, "css/site.css", "/static/", sample_names)

expect rewritten("src: url(\"../fonts/a.woff2\") format(\"woff2\")") == "src: url(\"../fonts/a.11.woff2\") format(\"woff2\")"
expect rewritten("a { background: url( ../img/b.png?v=1#x ) }") == "a { background: url( ../img/b.22.png?v=1#x ) }"
expect rewritten("@import 'base.css';") == "@import 'base.33.css';"
expect rewritten("@IMPORT \"base.css\";") == "@IMPORT \"base.33.css\";"
expect rewritten("@import url(./base.css);") == "@import url(./base.33.css);"
expect rewritten("a{b:URL(../img/b.png)} c{d:Url('../img/b.png')}") == "a{b:URL(../img/b.22.png)} c{d:Url('../img/b.22.png')}"
expect rewritten("a{b:url(/static/img/b.png)} c{d:url(/img/b.png)}") == "a{b:url(/static/img/b.22.png)} c{d:url(/img/b.png)}"
expect rewritten("a{b:image-set(\"../img/b.png\" 1x, url(../img/b.png) 2x)}") == "a{b:image-set(\"../img/b.22.png\" 1x, url(../img/b.22.png) 2x)}"
expect rewritten("a{b:-webkit-image-set('../img/b.png' 1x)} c{d:\"../img/b.png\"}") == "a{b:-webkit-image-set('../img/b.22.png' 1x)} c{d:\"../img/b.png\"}"
expect rewritten("/* url(../img/b.png) */ a{content:\"url(../img/b.png)\"} b{content:\"a\\\"url(../img/b.png)\"}") == "/* url(../img/b.png) */ a{content:\"url(../img/b.png)\"} b{content:\"a\\\"url(../img/b.png)\"}"
expect rewritten("a{b:myurl(../img/b.png)} c{d:url(data:image/png;base64,AA==)} e{f:url(https://x/img/b.png)} g{h:url(missing.png)}") == "a{b:myurl(../img/b.png)} c{d:url(data:image/png;base64,AA==)} e{f:url(https://x/img/b.png)} g{h:url(missing.png)}"
expect rewritten("x{y:url(../../img/b.png)} z{filter:url(\"#blur\")} w{v:url(") == "x{y:url(../../img/b.png)} z{filter:url(\"#blur\")} w{v:url("
expect Stylesheet.named("@import \"a.css\"; b{c:url(d.png)} /* url(e.png) */") == ["a.css", "d.png"]
expect Stylesheet.rewrite("x{y:url(img/b.png)}", "site.css", "/", sample_names) == "x{y:url(img/b.22.png)}"
expect Stylesheet.references("@import \"base.css\"; a{b:url(../img/b.png)} c{d:url(/x.png)}", "css/site.css", "/static/") == ["css/base.css", "img/b.png"]
