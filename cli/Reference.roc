## A path one file of the client names another by, in a stylesheet's `url()`
## or a page's `src` and `href`, and the edits a build makes to such paths.
Reference :: [].{

	## The file below the client folder that `raw`, written in `file` (itself
	## a path below the client folder), leads to: a relative path from
	## `file`'s folder, or an absolute one below `client_url`. Without its
	## query or fragment. Anything else, like `data:`, another site or a path
	## outside the client folder, is Elsewhere.
	resolve : Str, Str, Str -> Try(Str, [Elsewhere])
	resolve = |file, raw, client_url| {
		path = Reference.path_of(raw)
		scheme =
			match path.split_first("/") {
				Ok({ before, .. }) => before.contains(":")
				Err(_) => path.contains(":")
			}
		if path.is_empty() or path.starts_with("//") or scheme {
			return Err(Elsewhere)
		}
		(start, rest) =
			if path.starts_with("/") {
				if !path.starts_with(client_url) {
					return Err(Elsewhere)
				}
				([], path.drop_prefix(client_url))
			} else {
				(file.split_on("/").drop_last(1), path)
			}
		var $parts = start
		for part in rest.split_on("/") {
			if part == ".." {
				if $parts.is_empty() {
					return Err(Elsewhere)
				}
				$parts = $parts.drop_last(1)
			} else if part != "." and part != "" {
				$parts = $parts.append(part)
			}
		}
		Ok(Str.join_with($parts, "/"))
	}

	## `raw` with its file name swapped for the one `hashed` ends in. A hashed
	## file sits in the same folder as its plain one, so the rest of the path
	## still leads there.
	renamed : Str, Str -> Str
	renamed = |raw, hashed| {
		path = Reference.path_of(raw)
		rest = raw.drop_prefix(path)
		new_name = last_part(hashed)
		match path.split_last("/") {
			Ok({ before, .. }) => "${before}/${new_name}${rest}"
			Err(_) => "${new_name}${rest}"
		}
	}

	## The relative paths in `names`, written in `file`, that will not load from
	## a build, and why: they lead to one of `hashed`, which no longer has that
	## name, or to none of `kept` either. An absolute path can be a server's
	## route, so it is left alone.
	broken : List(Str), Str, Str, { kept : List(Str), hashed : List(Str) } -> List((Str, [Hashed, Missing]))
	broken = |names, file, client_url, { kept, hashed }| {
		kept_set = Set.from_list(kept)
		hashed_set = Set.from_list(hashed)
		names.keep_oks(
			|name| {
				if name.starts_with("/") {
					return Err(Fine)
				}
				target = Reference.resolve(file, name, client_url) ? |_| Fine
				if kept_set.contains(target) {
					Err(Fine)
				} else if hashed_set.contains(target) {
					Ok((name, Hashed))
				} else {
					Ok((name, Missing))
				}
			},
		)
	}

	## `bytes` with each edit's range replaced by its text. The edits are in
	## order and do not overlap, and an empty range inserts.
	apply : List(U8), List(Reference.Edit) -> Str
	apply = |bytes, edits| {
		var $total = 0
		var $from = 0
		for edit in edits {
			$total = $total + (edit.start - $from) + edit.text.count_utf8_bytes()
			$from = edit.end
		}
		if $from < bytes.len() {
			$total = $total + (bytes.len() - $from)
		}
		var $out = List.with_capacity($total)
		var $pos = 0
		for edit in edits {
			var $i = $pos
			while $i < edit.start {
				$out = $out.append(bytes.get($i) ?? 0)
				$i = $i + 1
			}
			for byte in Str.to_utf8(edit.text) {
				$out = $out.append(byte)
			}
			$pos = edit.end
		}
		var $i = $pos
		while $i < bytes.len() {
			$out = $out.append(bytes.get($i) ?? 0)
			$i = $i + 1
		}
		Str.from_utf8($out) ?? ""
	}

	Edit : { start : U64, end : U64, text : Str }

	## `raw` without its query and fragment.
	path_of : Str -> Str
	path_of = |raw| {
		before_query =
			match raw.split_first("?") {
				Ok({ before, .. }) => before
				Err(_) => raw
			}
		match before_query.split_first("#") {
			Ok({ before, .. }) => before
			Err(_) => before_query
		}
	}
}

last_part : Str -> Str
last_part = |path|
	match path.split_last("/") {
		Ok({ after, .. }) => after
		Err(_) => path
	}

expect Reference.resolve("css/site.css", "../fonts/a.woff2", "/") == Ok("fonts/a.woff2")
expect Reference.resolve("css/site.css", "../../fonts/a.woff2", "/") == Err(Elsewhere)
expect Reference.resolve("css/site.css", "/static/img/b.png?v=1", "/static/") == Ok("img/b.png")
expect Reference.resolve("css/site.css", "/img/b.png", "/static/") == Err(Elsewhere)
expect Reference.resolve("index.html", "/img/b.png", "/") == Ok("img/b.png")
expect Reference.resolve("index.html", "//cdn.example.com/b.png", "/") == Err(Elsewhere)
expect Reference.resolve("index.html", "data:image/png;base64,AA==", "/") == Err(Elsewhere)
expect Reference.resolve("index.html", "https://example.com/b.png", "/") == Err(Elsewhere)
expect Reference.broken(["./a.js", "../b.js", "./c.js"], "js/main.js", "/", { kept: ["b.js"], hashed: ["js/a.js"] }) == [("./a.js", Hashed), ("./c.js", Missing)]
expect Reference.broken(["./a.js?v=1"], "js/main.js", "/", { kept: ["js/a.js"], hashed: [] }) == []
expect Reference.broken(["base.css"], "css/site.css", "/", { kept: [], hashed: ["css/base.css"] }) == [("base.css", Hashed)]
expect Reference.broken(["/x.js", "../../out.js", "https://a.b/c.js", "#blur", "data:x"], "js/main.js", "/", { kept: [], hashed: ["x.js"] }) == []
expect Reference.broken(["a.png"], "site.css", "/static/", { kept: ["a.png"], hashed: [] }) == []
expect Reference.renamed("../img/b.png?v=1#x", "img/b.22.png") == "../img/b.22.png?v=1#x"
expect Reference.renamed("joy.js", "joy.11.js") == "joy.11.js"
expect Reference.apply(Str.to_utf8("ab cd"), [{ start: 0, end: 2, text: "xy" }, { start: 5, end: 5, text: "!" }]) == "xy cd!"
