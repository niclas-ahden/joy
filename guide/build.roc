#!/usr/bin/env roc
# Run:
#
#   ./build.roc
#
# From guide/, to write the guide's page into `www/index.html`:
# page.html with the index and every topic rendered into it (see Page).
# Serve www/ and open it to read the guide. The Deploy docs workflow
# publishes www/ at the root of the GitHub Pages site.
app [main!] {
	html: "https://github.com/niclas-ahden/joy-html/releases/download/0.18.0/6XAQypURmG12GNMHHZmjcXVGtctYy52mmPZoaUMWejRK.tar.zst",
	parser: "https://github.com/lukewilliamboswell/roc-parser/releases/download/10.0.0/9aBn5scsUBbtojAT2c8n6wmHDuJCBMscWSL1JnbKfy4P.tar.zst",
	pf: platform "https://github.com/niclas-ahden/basic-cli/releases/download/0.33.0/Fq5bDZLSFweKhmVmrg3pQQykCJmvqZsmijkN9fLwARv2.tar.zst",
}

import pf.Path
import pf.Stderr
import /Page

main! = |_args| {
	template = Path.utf8("page.html").read_utf8!()?
	match Page.fill(template) {
		Ok(page) => Path.utf8("www/index.html").write_utf8!(page)
		Err(NoMarker(marker)) => {
			Stderr.line!("error: page.html has no ${marker} to fill") ?? {}
			Err(Exit(1))
		}
	}
}
