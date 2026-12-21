#!/usr/bin/env roc
# Run:
#
#   ./build.roc --opt=speed                       every app, what tests.roc and CI want
#   ./build.roc --opt=speed examples/counter.roc  just that one, what watch.roc wants
#   ./build.roc --opt=speed counter,todomvc       just those, named with commas between
#
# To build the Rust host and link each app into `build/<opt>/<name>.wasm`.
# Run from the repo root.
#
# Flags need roc's `--` separator in front of them. Without it roc claims
# --opt and --help for itself instead of passing them on. Plain arguments,
# like the app name above, need no separator.
#
# `--opt` mirrors roc's own flag and is passed straight to `roc build`. It is
# required, there is no default: every caller says which level it wants, and
# each level builds into its own tree, `build/<opt>/<name>.wasm`, so a dev
# pass and a speed pass can never hand each other stale output.
#
# Set the environment variable `RUSTC` to pick another rustc, `SMALL_BUFFERS`
# to shrink the host's outbound buffers to a few words so every render
# exercises their growth path, `JOY_BENCH` to compile in the host's phase
# instrumentation (see tests/bench/), and `JOY_HOT` to build against the host
# for hot reloading (see `joy_hot` in host/host.rs), writing
# build/<opt>/<name>.hot.wasm.
app [main!] {
	pf: platform "https://github.com/niclas-ahden/basic-cli/releases/download/0.33.0/Fq5bDZLSFweKhmVmrg3pQQykCJmvqZsmijkN9fLwARv2.tar.zst",
	runtime: "tools/runtime/main.roc",
	weaver: "https://github.com/lukewilliamboswell/weaver/releases/download/0.10.2/7CdYzjBAJmprmnK45oTpmH6BXt76ZASN2Ck5uZQEoWsK.tar.zst",
}

import pf.Cmd
import pf.OsStr
import pf.Env
import pf.Path
import pf.Stderr
import weaver.Cli
import weaver.Param
import Args
import Util exposing [example_name, fail!, run!]
import runtime.JoyRuntime

main! = |args| {
	config = Args.parse!(parser, args, "--opt=speed examples/counter.roc")?
	opt = Args.check_opt!(config.opt)?

	Path.utf8("platform/targets/wasm32").create_all!()?
	Path.utf8("build/${opt}").create_all!()?

	hot = !(Env.var_str!("JOY_HOT") ?? "").is_empty()
	build_host!(hot, config.app_name.is_err())?

	# One app when named, every app otherwise. watch.roc names one: rebuilding
	# two dozen modules for an edit that touches a single app costs seconds on
	# every save. tests.roc and CI name none and get all.
	sources = match config.app_name {
		Ok(names) => names.split_on(",").map_try!(|name| find_source!(example_name(name)))?
		Err(NoValue) => list_sources!()?
	}

	# roc can exit 0 without writing anything, so drop each module up front and
	# check that it came back in finish_build!. A stale wasm must never reach
	# the tests, or the page watch.roc serves. Only the sources are dropped, so
	# working on one example leaves an earlier full build intact.
	_ = sources.map_try!(
		|src| {
			out = Path.utf8(wasm_path(src, opt, hot))
			if out.is_file!()? {
				out.delete!()
			} else {
				Ok({})
			}
		},
	)?

	# Several at once: each build is a roc process of its own, and with
	# --no-cache they share nothing.
	var $start = 0
	while $start < sources.len() {
		batch = sources.sublist({ start: $start, len: at_a_time })
		running = batch.map_try!(|src| Ok((src, start_build!(src, opt, hot)?)))?
		_ = running.map_try!(|(src, child)| finish_build!(src, opt, hot, child))?
		$start = $start + at_a_time
	}

	# A hot build is only for the hot reload harnesses, which mount it on the
	# runtime.js with every feature.
	if hot {
		return Ok({})
	}

	# Each app's runtime.js: the core plus the feature code of the platform
	# functions its wasm calls, the same file an app's release build makes
	# (see tools/runtime). The harnesses and e2e.roc run on it, so the tests
	# cover what an app would ship.
	core = Path.utf8("www/runtime.js").read_utf8!()?
	features = Path.utf8("www/features").list!()?
		.keep_if(|entry| Path.display(entry).ends_with(".js"))
		.map_try!(|entry| entry.read_utf8!())?
	_ = sources.map_try!(|src| write_runtime!(src, opt, core, features))?

	# And the runtime.js with every feature, which watch.roc serves. It never
	# has to keep up with the wasm, only with www/.
	seams = Path.utf8("www/hot-seams.js").read_utf8!()?
	runtime = match JoyRuntime.full({ core, features }) {
		Ok(js) => js
		Err(problem) => return fail!("the full runtime.js: ${Str.inspect(problem)}")
	}
	match JoyRuntime.hot({ runtime, seams }) {
		Ok(js) => Path.utf8("build/${opt}/runtime.js").write_utf8!(js)
		Err(problem) => fail!("the full runtime.js: ${Str.inspect(problem)}")
	}
}

## build/<opt>/<name>.runtime.js for an app built at that level.
runtime_path : Path.Path, Str -> Str
runtime_path = |src, opt| "build/${opt}/${example_name(Path.display(src))}.runtime.js"

write_runtime! = |src, opt, core, features| {
	wasm = Path.utf8(wasm_path(src, opt, False)).read_bytes!()?
	match JoyRuntime.generate({ core, features, wasm }) {
		Ok(js) => Path.utf8(runtime_path(src, opt)).write_utf8!(js)
		Err(problem) => fail!("runtime.js for ${Path.display(src)}: ${Str.inspect(problem)}")
	}
}

# Apps live in three directories, all built the same way into
# build/<opt>/<name>.wasm: examples/ holds the user-facing ones the README
# points at, examples/templates/ the projects ./joy init starts from, and
# tests/apps/ the fixtures the harnesses in tests/ drive. Those fixtures assert
# on internals (which nodes the diff reused, how many listeners are bound,
# render cost as a grid grows) instead of demonstrating anything, so they are
# not examples. Names must stay unique across all three, since the output is
# flat.
app_dirs = ["examples", "examples/templates", "tests/apps"]

# The named app, in whichever directory holds it. `counter`,
# `examples/counter.roc`, `tests/apps/vdom.roc` and `examples/spa-todomvc` all
# work: the argument's directory is dropped and only the name is looked up,
# so watch.roc can pass whatever the user typed. A flat app is
# <dir>/<name>.roc, a directory app is <dir>/<name>/app.roc, and one that is
# a ./joy project keeps its app in client/, <dir>/<name>/client/app.roc.
find_source! = |name| {
	found = app_dirs
		.map(|dir| [Path.utf8("${dir}/${name}.roc"), Path.utf8("${dir}/${name}/app.roc"), Path.utf8("${dir}/${name}/client/app.roc")])
		.join()
		.map_try!(|path| path.is_file!().map_ok(|exists| { path, exists }))?
		.keep_if(|candidate| candidate.exists)

	match found.first() {
		Ok(candidate) => Ok(candidate.path)
		Err(_) => fail!("no such app: ${name}.roc or ${name}/app.roc (looked in ${Str.join_with(app_dirs, ", ")})")
	}
}

# Every app in every source directory. A flat app is one <dir>/<name>.roc
# file; an app that brings a page, styles or tests of its own is a directory,
# <dir>/<name>/, built from its app.roc (see tests/apps/hydrate_lab/), or from
# its client/app.roc when it is a ./joy project (see examples/spa-todomvc/).
list_sources! = ||
	app_dirs
		.map_try!(|dir| sources_in!(dir))
		.map_ok(|per_dir| per_dir.join())

sources_in! = |dir| {
	entries = Path.utf8(dir).list!()?
	entries
		.map_try!(
			|entry| {
				display = Path.display(entry)
				if display.ends_with(".roc") {
					Ok([entry])
				} else if entry.is_dir!()? {
					nested = [Path.utf8("${display}/app.roc"), Path.utf8("${display}/client/app.roc")]
					nested.keep_if_try!(|path| path.is_file!())
				} else {
					# A file that is no app, like a README.
					Ok([])
				}
			},
		)
		.map_ok(|per_entry| per_entry.join())
}

# build/<opt>/<name>.wasm for examples/<name>.roc or tests/apps/<name>.roc.
wasm_path : Path.Path, Str, Bool -> Str
wasm_path = |src, opt, hot| "build/${opt}/${example_name(Path.display(src))}${if (hot) ".hot" else ""}.wasm"

# The Rust host becomes one relocatable wasm object (staticlib crate-type plus
# --emit obj). no_std and panic=abort keep it import-free. It defines the six
# roc_* runtime symbols and leaves roc_init/roc_update/roc_render to the
# compiled app.
#
# host.rs derives its offsets and strides from host/roc_platform_abi.rs, whose
# layout asserts turn ABI drift into a compile error. That file is committed
# and hand-maintained: `roc glue` rejects a platform whose `requires` types
# hold type variables (Model and Msg here), so there is nothing to regenerate
# it with.
build_host! = |hot, every_app| {
	small_buffers = if (Env.var_str!("SMALL_BUFFERS") ?? "").is_empty() {
		[]
	} else {
		["--cfg", "small_buffers"]
	}
	joy_bench = if (Env.var_str!("JOY_BENCH") ?? "").is_empty() {
		[]
	} else {
		["--cfg", "joy_bench"]
	}
	run!(
		Env.var_str!("RUSTC") ?? "rustc",
		["--edition", "2021", "--target", "wasm32-unknown-unknown", "--crate-type", "staticlib"]
			.concat(["-C", "opt-level=2", "-C", "panic=abort", "--emit", "obj"])
			.concat(small_buffers)
			.concat(joy_bench)
			.concat(["host/host.rs", "-o", "platform/targets/wasm32/host.wasm"]),
	)?
	# A full build leaves the host ./joy dev links too, so the tests that run it
	# side by side do not each set out to build it.
	if hot or every_app {
		host_hot!(small_buffers.concat(joy_bench), "platform/targets/wasm32/host-hot.wasm")?
	}
	if hot {
		prepare_hot_platform!()?
		host_hot!(small_buffers.concat(joy_bench), "${hot_platform}/targets/wasm32/host.wasm")
	} else {
		Ok({})
	}
}

host_hot! = |flags, out|
	run!(
		Env.var_str!("RUSTC") ?? "rustc",
		["--edition", "2021", "--target", "wasm32-unknown-unknown", "--crate-type", "staticlib"]
			.concat(["-C", "opt-level=2", "-C", "panic=abort", "--emit", "obj", "--cfg", "joy_hot"])
			.concat(flags)
			.concat(["host/host.rs", "-o", out]),
	)

# A hot build links a copy of the platform whose host.wasm has hot reload
# compiled in, put in the platform's place with roc's `--replace-dep`, the way
# ./joy dev does it. The plain host stays where it was.
hot_platform = "build/hot-platform"

prepare_hot_platform! = || {
	Path.utf8("${hot_platform}/targets/wasm32").create_all!()?
	_ = Path.utf8("platform").list!()?
		.keep_if(|entry| Path.display(entry).ends_with(".roc"))
		.map_try!(
			|entry| {
				text = entry.read_utf8!()?
				# The file name, not the listed path with "platform/" swapped out:
				# on Windows that path is `platform\main.roc`, so it'd match
				# nothing and the file would be written back over itself.
				name = Path.display(Path.filename(entry)?)
				Path.utf8("${hot_platform}/${name}").write_utf8!(text.replace_each("# hot: ", ""))
			},
		)?
	Ok({})
}

# How many apps build at once. A build is mostly one thread of roc and LLVM.
at_a_time = 12

# The platform an app names, the way roc's `--replace-dep` wants it: a URL
# as written, which is what the apps name once CI points them at a bundle,
# and this checkout's platform otherwise.
declared_platform : Str, Str -> Str
declared_platform = |source, here|
	match source.split_first("platform \"") {
		Ok({ after, .. }) =>
			match after.split_first("\"") {
				Ok({ before, .. }) if before.starts_with("http") => before
				_ => "${here}/platform/main.roc"
			}

		Err(_) => "${here}/platform/main.roc"
	}

expect declared_platform("app [main] { pf: platform \"../../platform/main.roc\" }", "/j") == "/j/platform/main.roc"
expect declared_platform("app [main] { pf: platform \"http://127.0.0.1:8788/x.tar.zst\" }", "/j") == "http://127.0.0.1:8788/x.tar.zst"

# Start roc on one app, for finish_build! to wait for.
start_build! = |path, opt, hot| {
	src = Path.display(path)
	out = wasm_path(path, opt, hot)
	here = Path.display(Env.cwd!()?)
	swap_platform = if (hot) ["--replace-dep", declared_platform(path.read_utf8!()?, here), "${here}/${hot_platform}/main.roc"] else []

	## Memory size
	# Roc sizes the memory itself when no `--wasm-memory` is given: roughly
	# the data section of the app (constants etc. from the user's app) plus
	# the stack size. Since the data section is app-dependent we don't want
	# to have to specify a fixed memory size.
	#
	## Stack size
	# We are using a fixed stack size of 1 MiB, which by testing corresponds to
	# roughly 10 000 levels of HTML nesting. Ergo, it _should_ not overflow, but
	# if we learn we're wrong we can always increase it or make it user-definable.
	#
	# Roc links wasm32 with `--stack-first`, so the stack sits at the lowest
	# addresses and grows down toward 0, with static data and the heap above
	# it. An overflow wraps below 0 to an address near 4 GiB, which traps out of
	# bounds as long as memory has not grown that far
	# (tests/check_stack_overflow.mjs).
	#
	# The engine's native call stack is a separate limit, and in optimized
	# builds it usually binds first.
	Cmd.new(OsStr.from_str("roc"))
		.args(["build", "--opt=${opt}", "--target=wasm32", "--wasm-stack-size=1048576", "--no-cache"].concat(swap_platform).concat(["--output=${out}", src]).map(OsStr.from_str))
		.stdout(Capture)
		.stderr(Capture)
		.spawn_leashed!()
}

# Wait for a build that start_build! started, and stop unless it is clean.
#
# roc spreads its diagnostics across stdout and stderr, and a run that reports
# errors can exit 0, so both streams are read whatever the exit code was.
#
# roc exits 2 when it emits warnings but 0 even when it reports errors, so the
# summary line decides, not the exit code. One warning is expected:
# examples/logging.roc keeps a `dbg` on purpose to demonstrate the console.debug
# stream, and `dbg` in an optimized build warns by design. Any other warning, an
# error, or a module that never got written fails the build.
#
# The expected warning is recognised by its title, matched with the case folded
# away: roc titled its diagnostics in capitals until 2026-08, and a compiler
# from either side of that change must build this repo.
finish_build! = |path, opt, hot, child| {
	src = Path.display(path)
	out = wasm_path(path, opt, hot)
	output = match child.wait!() {
		Ok(ended) => Str.from_utf8_lossy(ended.stdout_bytes.concat(ended.stderr_bytes))
		Err(_) => return fail!("could not run roc build for ${src}")
	}
	lines = output.split_on("\n")
	clean = match lines.keep_oks(summary_counts).last() {
		Ok(counts) =>
			counts.errors == 0
				and counts.warnings
					== lines.count_if(|line| line.with_ascii_lowercased().contains("in optimized build"))

		Err(_) => Bool.False
	}

	if clean and Path.utf8(out).is_file!()? {
		render_pages!(path, opt)
	} else {
		Stderr.line!(output)?
		fail!("roc build failed for ${src}")
	}
}

# A directory app with an ssr.roc next to its app.roc gets server-rendered
# pages as well: the generator renders the app's own view with joy-html into
# build/<opt>/ssr/<name>/, and www/serve.mjs serves those pages in place of
# the plain shell, so the browser tests can boot the app over real markup
# (see tests/apps/hydrate_lab).
render_pages! = |path, opt| {
	src = Path.display(path)
	generator = "${src.drop_suffix("app.roc")}ssr.roc"
	if src.ends_with("/app.roc") and Path.utf8(generator).is_file!()? {
		run!("roc", [generator, "build/${opt}/ssr/${example_name(src)}"])
	} else {
		Ok({})
	}
}

parser : Cli.CliParser({ opt : Str, app_name : Try(Str, [NoValue]) })
parser = Cli.assert_valid(
	Cli.finish(
		{
			opt: Args.opt_option,
			app_name: Param.maybe_str({
				name: "app",
				help: "Build only this app, e.g. counter or examples/counter.roc, or these, with commas between. Builds every app when omitted.",
			}),
		}.Cli,
		{
			name: "build",
			version: "",
			authors: [],
			description: "Build the Rust host and link each Joy app into build/<opt>/<name>.wasm.",
			text_style: Plain,
		},
	),
)

# Read the counts out of a line like "0 errors and 1 warning found in 704ms".
# Lines that are not a summary fail to parse and are skipped by the caller.
summary_counts : Str -> Try({ errors : U64, warnings : U64 }, [NotFound])
summary_counts = |line| {
	at_error = line.split_first(" error")?
	at_and = at_error.after.split_first(" and ")?
	at_warning = at_and.after.split_first(" warning")?
	errors = U64.from_str(at_error.before.trim()).map_err(|_| NotFound)?
	warnings = U64.from_str(at_warning.before.trim()).map_err(|_| NotFound)?
	Ok({ errors, warnings })
}
