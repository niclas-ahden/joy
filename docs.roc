#!/usr/bin/env roc
# Run:
#
#   ./docs.roc
#   ./docs.roc --output=site/main
#   ./docs.roc --output=generated-docs --version=0.35.0
#
# To write the platform's API docs into generated-docs/, or the folder
# `--output` names, and make three changes to what `roc docs` writes:
#
# - A few words of welcome on the first page. `roc docs` leaves that page
#   empty for a package of several modules and has no place to take an intro
#   from.
# - No `:= []` under the name of a module that is only a place for its
#   functions, like Http. It is how such a module is written, and says
#   nothing to someone reading its docs.
# - Joy and the version from `--version` in each page's title and above the
#   menu, like "Joy 0.35.0 docs". `roc docs` names the package "main" after
#   platform/main.roc. Without `--version` it's just "Joy".
#
# Run from the repo root.
app [main!] {
	pf: platform "https://github.com/niclas-ahden/basic-cli/releases/download/0.32.0/3MnQnCrtfe6XS5qx58MnAGU6iWk8i1N24MYfoejcWeax.tar.zst",
}

import pf.OsStr
import pf.Path
import pf.Stdout
import Util exposing [fail!, run!]

# Where the intro goes: right above the drawing roc docs fills the page with.
marker = "        <div class=\"index-decoration\">"

# The classes are the ones a module's page has, so the intro reads like the
# top of one. The guide is one folder up from the docs of any release.
intro =
	\\        <div class="main-content">
	\\        <h1 class="module-name">Joy API Documentation</h1>
	\\        <div class="module-doc">
	\\        <p>Hi there! Check out each module in the menu and please <a href="https://github.com/niclas-ahden/joy/issues">report an issue</a> or <a href="https://github.com/niclas-ahden/joy/pulls">open a pull request</a> if you see potential for improvements.</p>
	\\        <p>Want an introduction to Joy? See <a href="../">the Joy guide</a>, that's the best place to get started!</p>
	\\        </div>
	\\        </div>
	\\

# What `roc docs` writes under a module's name when the module is a type with
# no values, there to hold functions.
empty_type = "        <pre class=\"entry-type-def\"><code class=\"entry-type-def-code\">:= []</code></pre>\n"

# What `roc docs` calls the package: above the menu on every page, and in the
# first page's title. A module's page is titled like "Http Docs".
package_name = ">main</a></h1>"
index_title = "<title>main Docs</title>"
module_title = " Docs</title>"

main! = |args| {
	flags = args.map(OsStr.display)
	dir = flags.find_first(|arg| arg.starts_with("--output=")).map_ok(|arg| arg.drop_prefix("--output=")) ?? "generated-docs"
	version = flags.find_first(|arg| arg.starts_with("--version=")).map_ok(|arg| arg.drop_prefix("--version=")) ?? ""
	name = if version == "" { "Joy" } else { "Joy ${version}" }
	run!("roc", ["docs", "platform/main.roc", "--output=${dir}"])?

	index = Path.utf8("${dir}/index.html")
	page =
		match index.read_utf8!() {
			Ok(text) => text
			Err(_) => fail!("roc docs wrote no ${dir}/index.html")?
		}
	if !(page.contains(package_name) and page.contains(index_title)) {
		fail!("roc docs no longer names the package \"main\" the way docs.roc looks for it. Look at the title and the name above the menu in ${dir}/index.html, and change `package_name` and `index_title` in docs.roc.")?
	}
	named = page.replace_each(index_title, "<title>${name} docs</title>").replace_each(package_name, ">${name}</a></h1>")
	match named.split_first(marker) {
		Ok({ before, after }) => index.write_utf8!("${before}${intro}${marker}${after}")?
		Err(_) => fail!("The first page of the docs no longer has the place where docs.roc puts Joy's intro. Look at what roc docs writes in ${dir}/index.html now, and change `marker` in docs.roc.")?
	}
	pages = Path.utf8(dir).list!()?.map(|entry| Path.utf8("${Path.display(entry)}/index.html"))
	var $tidied = 0.U64
	for module_page in pages {
		match module_page.read_utf8!() {
			Ok(html) => {
				if html.contains(empty_type) {
					$tidied = $tidied + 1
				}
				tidy = html.replace_each(empty_type, "")
				module_page.write_utf8!(tidy.replace_each(module_title, " | ${name} docs</title>").replace_each(package_name, ">${name}</a></h1>"))?
			}

			# Not a module's folder.
			Err(_) => {}
		}
	}
	Stdout.line!("The API docs for ${name} are in ${dir}, with Joy's intro on their first page and ${$tidied.to_str()} modules without an empty type under their name.")
}
