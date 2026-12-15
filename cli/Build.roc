import pf.Cmd
import pf.Crypt
import pf.Env
import pf.Monotonic
import pf.OsStr
import pf.Path
import pf.Stderr
import pf.Stdout
import pf.System
import joy_runtime.JoyRuntime
import weaver.Cli
import weaver.Opt
import weaver.SubCmd
import Args
import CustomEffects
import Compile
import Generated
import HtmlPage
import JsonText
import Project
import Reference
import Script
import Stylesheet

## `./joy build`: what ships, into dist/ or `--out-dir`. The bundles go to
## client/ under hashed names with joy.js and runtime.js beside them, the
## server to server/main, and assets.json lists every name a page loads.
##
## The other functions here are shared with `./joy dev`.
Build :: [].{
	Options : { out_dir : Str, opt : Str, debug : Bool, jobs : Try(Str, [NoValue]), no_server : Bool, server_opt : Str, server_target : Try(Str, [NoValue]), specialize : Try(Str, [NoValue]), server_specialize : Try(Str, [NoValue]), public_dir : Str, client_url : Try(Str, [NoValue]), before : List(Str) }

	## `./joy build` as a weaver subcommand, which also writes its --help.
	command : (Build.Options -> command) -> SubCmd.SubcommandParserConfig(command)
	command = |wrap|
		SubCmd.finish(
			{
				out_dir: Opt.str({ short: "", long: "out-dir", help: "Write here instead of dist/, a directory inside the project.", default: Value("dist") }),
				opt: Opt.str({ short: "", long: "opt", help: "The bundles' roc --opt: size, speed or dev.", default: Value("size") }),
				debug: Opt.flag({ short: "", long: "debug", help: "The whole runtime, and roc's --debug." }),
				jobs: Opt.maybe_str({ short: "", long: "jobs", help: "Limit how many builds run at once. Without it they all start at once." }),
				no_server: Opt.flag({ short: "", long: "no-server", help: "Build the bundles alone." }),
				server_opt: Opt.str({ short: "", long: "server-opt", help: "The server's roc --opt.", default: Value("speed") }),
				server_target: Opt.maybe_str({ short: "", long: "server-target", help: "Cross-compile the server, roc's --target." }),
				specialize: Opt.maybe_str({ short: "", long: "specialize", help: "The bundles' roc --specialize, yes or no. Unset, roc's default." }),
				server_specialize: Opt.maybe_str({ short: "", long: "server-specialize", help: "The server's roc --specialize, yes or no. Unset, roc's default." }),
				public_dir: Opt.str({ short: "", long: "public-dir", help: "The folder of files copied as they are.", default: Value("public") }),
				client_url: Opt.maybe_str({ short: "", long: "client-url", help: "Where the app serves client/, / by default. Stylesheets and pages in public/ get the hashed names of files below it too. ($JOY_CLIENT_URL)" }),
				before: Opt.str_list({ short: "", long: "before", help: "Run this command in a shell first, and stop if it fails, to compile what goes in assets/. Repeatable." }),
			}.Cli,
			{
				name: "build",
				description: "Build everything you deploy into dist/: the bundles, the server, public/, assets/ with hashed names, and assets.json. Arguments after -- go to roc.",
				mapper: wrap,
			},
		)

	## Build with `options`, and `roc` given to every roc build as it is.
	run! : Build.Options, List(Str) => Try({}, _)
	run! = |options, roc| {
		out = resolve_out_dir!(options.out_dir)?
		opt = options.opt
		server_opt = options.server_opt
		debug = options.debug
		jobs = parse_jobs!(Args.given(options.jobs))?
		started = Monotonic.now!()

		{ bundles, .. } = Project.find!()?
		server =
			if options.no_server {
				None
			} else {
				Project.server!()
			}
		if bundles.is_empty() and server == None {
			return fail!("There are no bundles under client/ and no server/main.roc, so there is nothing to build.")
		}
		# Before the output directory is touched, so a build that cannot start
		# leaves the last one as it was.
		need_roc!()?
		check_releases!(bundles)?
		ensure_hosts!(bundles)?
		run_before!(options.before)?
		check_output_target!(out)?

		staging = "${out}.joy-staging"
		_ = Path.utf8(staging).delete_all!()
		public_dir = options.public_dir.drop_suffix("/")
		client_url = client_url!(Args.given(options.client_url))
		built_result = build_into_staging!(staging, out, options, roc, bundles, server, { debug, opt, server_opt, jobs, public_dir, client_url })
		match built_result {
			Ok({ assets, public_files }) => {
				swap_output!(staging, out)?
				warn_about_paths!(assets, public_dir, public_files, client_url)
				took = Monotonic.since(Monotonic.now!(), started)
				built =
					if bundles.is_empty() {
						"the server"
					} else {
						"${bundles.len().to_str()} bundle${plural(bundles.len())}${if (server == None) "" else " and the server"}"
					}
				Stdout.line!("Built ${built} into ${out}/ in ${seconds(took)}")
			}
			Err(err) => {
				_ = Path.utf8(staging).delete_all!()
				Err(err)
			}
		}
	}

	## Every file below `root`, by its path from `root`, links skipped.
	list_files! : Str => Try(List(Str), _)
	list_files! = |root| files_below!(root)

	## A command line as the user's shell would run it.
	shell! : Str => Cmd.Command
	shell! = |line|
		match System.target!().os() {
			Windows(_) => Cmd.new(OsStr.from_str("cmd")).args(["/C", line].map(OsStr.from_str))
			_ => Cmd.new(OsStr.from_str("sh")).args(["-c", line].map(OsStr.from_str))
		}

	## roc's --specialize when one is given, and nothing for roc's default.
	specialize_flag : Try(Str, [NoValue]) -> List(Str)
	specialize_flag = |given|
		match given {
			Ok(value) => ["--specialize=${value}"]
			Err(NoValue) => []
		}

	## The roc flags of a bundle's build, with Joy's 1 MiB wasm stack.
	bundle_args : Str, Bool, List(Str) -> List(Str)
	bundle_args = |opt, debug, roc|
		["build", "--target=wasm32", "--opt=${opt}", "--wasm-stack-size=1048576"]
			.concat(if (debug) ["--debug"] else [])
			.concat(roc)

	## Bundles on different releases share one joy.js, so they must agree.
	check_releases! : List(Project.Bundle) => Try({}, _)
	check_releases! = |bundles| {
		releases = bundles.map_try!(|bundle| Ok((bundle, release_of!(bundle))))?
		distinct = releases.fold([], |seen, (_, release)| if (seen.contains(release)) seen else seen.append(release))
		if distinct.len() > 1 {
			lines = releases.map(|(bundle, release)| "  ${bundle.id}: ${release}")
			fail!(Str.join_with(["The bundles name different Joy releases, and they share one joy.js. Move them all to one:"].concat(lines), "\n"))
		} else {
			Ok({})
		}
	}

	## A checkout's wasm host, built when it is missing or older than its
	## source, the way the checkout's own build.roc builds it.
	ensure_hosts! : List(Project.Bundle) => Try({}, _)
	ensure_hosts! = |bundles| {
		checkouts = bundles.fold(
			[],
			|seen, bundle|
				match Project.checkout(bundle) {
					Some(dir) if !seen.contains(dir) => seen.append(dir)
					_ => seen
				},
		)
		checkouts.fold_try!({}, |_, checkout| ensure_host!(checkout))
	}

	## runtime.js: Joy's core with every feature, or with the features the
	## given wasm modules call. And `custom`, the module of the JavaScript the
	## project and its packages bring, empty when there is none.
	runtime! : List(Project.Bundle), [Full, Used(List(List(U8)))] => Try({ runtime : Str, custom : Str }, _)
	runtime! = |bundles, which| {
		written = www_of!(bundles)?
		www =
			match which {
				Full => written
				Used(_) => minified_or!(written)
			}
		core = Path.utf8("${www}/runtime.js").read_utf8!() ? |_| NoRuntime(www)
		# Joy's own features, then those of the project and its packages. A
		# module that brings a browser feature has its JavaScript beside it,
		# in the format of Joy's own.
		joys = (Path.utf8("${www}/features").list!() ?? []).map(Path.display).keep_if(|file| file.ends_with(".js"))
		brought = Project.feature_files!(bundles)
		files = joys.concat(brought)
		features = files.map_try!(|file| Path.utf8(file).read_utf8!())?
		# The file with a section whose `////` line has these words in it.
		holder = |words|
			files
				.map_with_index(|file, index| (file, features.get(index) ?? ""))
				.find_first(|(_, source)| "\n${source}".split_on("\n//// ").drop_first(1).any(|section| "${section.split_on("\n").first() ?? ""} ".contains("${words} ")))
				.map_ok(|(file, _)| file)
				?? "one of the JavaScript files"
		own = features.take_first(joys.len())
		custom = features.drop_first(joys.len())
		made =
			match which {
				Full =>
					match (JoyRuntime.full({ core, features: own }), JoyRuntime.custom_module(custom, Every)) {
						(Ok(runtime), Ok(theirs)) => Ok({ runtime, custom: theirs })
						(Err(problem), _) => Err(problem)
						(_, Err(problem)) => Err(problem)
					}

				Used(wasms) => JoyRuntime.generate_all({ core, features: own, custom, wasms })
			}
		match made {
			Ok(both) => Ok(both)
			Err(BadSection(header)) => fail!("The line `//// ${header}` in ${holder(header)} does not start a section. A section starts with `//// effect <id>`, `//// subscription <id>` or `//// helper <name>`, and can end with `needs <helper> ...`.")
			Err(MissingHelper(name)) => fail!("A section of JavaScript needs the helper ${name}, and no section starts with `//// helper ${name}`. The files read are ${Str.join_with(files, ", ")}.")
			Err(problem) => fail!("Could not put runtime.js together from ${Str.join_with(files, ", ")}: ${Str.inspect(problem)}")
		}
	}

	## The runtime.js ./joy dev serves: every feature, with hot reloading's additions
	## and, in a block of its own, its code and the port of the dev server.
	dev_runtime! : List(Project.Bundle), U16 => Try({ runtime : Str, custom : Str }, _)
	dev_runtime! = |bundles, port| {
		www = www_of!(bundles)?
		{ runtime, custom } = runtime!(bundles, Full)?
		missing = |_| NoRuntime("There is no hot reloading in ${www}. This Joy release is older than ./joy's.")
		seams = Path.utf8("${www}/hot-seams.js").read_utf8!() ? missing
		hot = Path.utf8("${www}/hot.js").read_utf8!() ? missing
		match JoyRuntime.hot({ runtime, seams }) {
			Ok(js) => {
				with_hot = "${js}\n{\nconst JOY_DEV_PORT = ${port.to_str()};\n${hot}\n}\n"
				Ok({ runtime: if (custom == "") with_hot else JoyRuntime.with_custom(with_hot, "effects.js"), custom })
			}
			Err(problem) => fail!("Could not add hot reloading to runtime.js from ${www}: ${Str.inspect(problem)}")
		}
	}

	## A release's files, which roc fetches on the first build of an app on it.
	## ./joy dev reads them before it builds anything.
	fetch_release! : List(Project.Bundle) => Try({}, _)
	fetch_release! = |bundles| {
		first =
			match bundles {
				[bundle, ..] => bundle
				[] => return Ok({})
			}
		if Path.utf8(Project.www!(first)).is_dir!() ?? False {
			return Ok({})
		}
		Stdout.line!("Fetching Joy")?
		_ =
			Cmd.new(OsStr.from_str("roc"))
				.args(["check", first.file].map(OsStr.from_str))
				.run!()?
		if Path.utf8(Project.www!(first)).is_dir!() ?? False {
			Ok({})
		} else {
			fail!("Could not fetch ${first.joy}.")
		}
	}

	## joy.js, the loader that mounts every bundle root on a page.
	loader! : List(Project.Bundle) => Try(Str, _)
	loader! = |bundles| {
		www = www_of!(bundles)?
		match Path.utf8("${www}/joy.js").read_utf8!() {
			Ok(js) => Ok(js)
			Err(_) => fail!("There is no joy.js in ${www}. This Joy release is older than ./joy's loader.")
		}
	}

	## The loader a build ships.
	shipped_loader! : List(Project.Bundle), Bool => Try(Str, _)
	shipped_loader! = |bundles, debug| {
		written = www_of!(bundles)?
		www = if (debug) written else minified_or!(written)
		match Path.utf8("${www}/joy.js").read_utf8!() {
			Ok(js) => Ok(js)
			Err(_) => fail!("There is no joy.js in ${www}. This Joy release is older than ./joy's loader.")
		}
	}

	fail! : Str => Try(_ok, [Exit(I32)])
	fail! = |message| {
		Stderr.line!(message) ?? {}
		Err(Exit(1))
	}

	## Stop, and say so, when there is no roc to build with.
	need_roc! : () => Try({}, [Exit(I32)])
	need_roc! = ||
		match Cmd.new(OsStr.from_str("roc")).args([OsStr.from_str("version")]).run!() {
			Ok(_) => Ok({})
			Err(_) => fail!("./joy builds with roc, and there is no roc on the PATH.")
		}

	## Where the app serves client/: `given`, or $JOY_CLIENT_URL, or /, with a
	## slash at each end.
	client_url! : [Some(Str), None] => Str
	client_url! = |given| {
		value =
			match given {
				Some(url) => url
				None => Env.var_str!(OsStr.from_str("JOY_CLIENT_URL")) ?? "/"
			}
		"/${value.drop_prefix("/").drop_suffix("/")}/".replace_each("//", "/")
	}

	parse_jobs! : [Some(Str), None] => Try(Compile.Limit, _)
	parse_jobs! = |given|
		match given {
			None => Ok(All)
			Some(text) =>
				match U64.from_str(text) {
					Ok(jobs) if jobs > 0 => Ok(AtMost(jobs))
					_ => fail!("--jobs takes a number of builds to run at once, not ${text}.")
				}
		}

	## Print a finished build, with its log when it failed or warned.
	report! : Compile.Result => Try({}, _)
	report! = |result|
		match result.outcome {
			Built if result.warnings.is_empty() => Stdout.line!("  built ${result.job.name}")
			Built => Stdout.line!("  built ${result.job.name}, with warnings:\n${result.log}")
			Failed => Stderr.line!("  ${result.job.name} failed:\n${result.log}")
		}

	plural : U64 -> Str
	plural = |count| if (count == 1) "" else "s"

	seconds : _ -> Str
	seconds = |duration| {
		tenths = duration.to_millis() // 100
		"${(tenths // 10).to_str()}.${(tenths % 10).to_str()}s"
	}
}

## Run each --before command on the terminal. Before anything is built or
## emptied, so one that fails leaves the last build as it was.
run_before! : List(Str) => Try({}, _)
run_before! = |commands| {
	for command in commands {
		Stdout.line!("Running ${command}")?
		match Build.shell!(command).call!() {
			Ok({}) => {}
			Err(Interrupted) => return Err(Exit(130))
			Err(_) => return Build.fail!("--before failed, so nothing was built: ${command}")
		}
	}
	Ok({})
}

executable! : Str => Str
executable! = |name|
	match System.target!().os() {
		Windows(_) => "${name}.exe"
		_ => name
	}

## The release a bundle names, by where its runtime lives: a URL as written,
## a checkout by its real path.
release_of! : Project.Bundle => Str
release_of! = |bundle| {
	www = Project.www!(bundle)
	match Path.utf8(www).canonicalize!() {
		Ok(real) => Path.display(real)
		Err(_) => bundle.joy
	}
}

## Write the loader and the runtime of a build, and say what they are called.
## A project without bundles gets neither: its pages are its server's own, and
## assets.json keeps the plain names, which nothing asks for.
write_joy_files! : Str, Str, List(Project.Bundle), List((Str, Str)), Bool => Try({ joy_name : Str, runtime_name : Str, effects_names : List(Str) }, _)
write_joy_files! = |dir, display_out, bundles, names, debug| {
	if bundles.is_empty() {
		return Ok({ joy_name: "joy.js", runtime_name: "runtime.js", effects_names: [] })
	}
	wasms = names.map_try!(|(_, name)| Path.utf8("${dir}/client/${name}").read_bytes!())?
	match CustomEffects.check!(bundles, wasms) {
		Ok({}) => {}
		Err(Problems(what)) => return Build.fail!("${what}\n\nThe custom effects do not check out, so ${display_out}/ is incomplete.")
	}
	match CustomEffects.brought!(bundles) {
		[] => {}
		files => Stdout.line!("  with custom effects from ${Str.join_with(files, ", ")}")?
	}
	made = Build.runtime!(bundles, if (debug) Full else Used(wasms))?
	# The custom effects are a module of their own, which the runtime loads
	# by a hashed name, as joy.js loads the runtime.
	effects_name = if (made.custom == "") "" else "effects.${short_hash(Crypt.hash!(Str.to_utf8(made.custom), Sha256))}.js"
	runtime = if (made.custom == "") made.runtime else JoyRuntime.with_custom(made.runtime, effects_name)
	if made.custom != "" {
		Path.utf8("${dir}/client/effects.js").write_utf8!(made.custom)?
		Path.utf8("${dir}/client/${effects_name}").write_utf8!(made.custom)?
	}
	# The runtime has to match the wasm, so joy.js imports it by a hashed
	# name, which no cache keeps past a deploy. runtime.js stays beside it
	# for pages that mount by hand.
	runtime_name = "runtime.${short_hash(Crypt.hash!(Str.to_utf8(runtime), Sha256))}.js"
	Path.utf8("${dir}/client/runtime.js").write_utf8!(runtime)?
	Path.utf8("${dir}/client/${runtime_name}").write_utf8!(runtime)?
	loader = Build.shipped_loader!(bundles, debug)?.replace_each("'./runtime.js'", "'./${runtime_name}'").replace_each("\"./runtime.js\"", "\"./${runtime_name}\"")
	joy_name = "joy.${short_hash(Crypt.hash!(Str.to_utf8(loader), Sha256))}.js"
	Path.utf8("${dir}/client/${joy_name}").write_utf8!(loader)?
	Ok({ joy_name, runtime_name, effects_names: if (made.custom == "") [] else ["effects.js", effects_name] })
}

## The minified copies of `www` a release ships. A checkout has none, and gets
## the files as written.
minified_or! : Str => Str
minified_or! = |www|
	if (Path.utf8("${www}/min/runtime.js").is_file!() ?? False) "${www}/min" else www

www_of! : List(Project.Bundle) => Try(Str, _)
www_of! = |bundles|
	match bundles {
		[first, ..] => Ok(Project.www!(first))
		[] => Build.fail!("There are no bundles, so there is no Joy release to take the runtime from.")
	}

ensure_host! : Str => Try({}, _)
ensure_host! = |checkout| {
	source = Path.utf8("${checkout}/host/host.rs")
	if !(source.is_file!() ?? False) {
		return Ok({})
	}
	for (name, flags) in [("host", []), ("host-hot", ["--cfg", "joy_hot"])] {
		host = Path.utf8("${checkout}/platform/targets/wasm32/${name}.wasm")
		stale =
			match (host.time_modified!(), source.time_modified!()) {
				(Ok(built), Ok(changed)) => built.is_lt(changed)
				_ => True
			}
		if stale {
			Stdout.line!("Building Joy's wasm host ${name}.wasm in ${checkout}")?
			staged = "${checkout}/platform/targets/wasm32/${name}.wasm.joy-new"
			rustc = Env.var_str!("RUSTC") ?? "rustc"
			built =
				Cmd.new(OsStr.from_str(rustc))
					.args(
						["--edition", "2021", "--target", "wasm32-unknown-unknown", "--crate-type", "staticlib", "-C", "opt-level=2", "-C", "panic=abort", "--emit", "obj"]
							.concat(flags)
							.concat(["${checkout}/host/host.rs", "-o", staged])
							.map(OsStr.from_str),
					)
					.run!()?
			if built.status != Exited(0) {
				return Build.fail!("Building Joy's wasm host failed:\n${Str.from_utf8_lossy(built.stderr_bytes)}")
			}
			Path.utf8(staged).rename!(host)?
		}
	}
	Ok({})
}

## Resolve `--out-dir` to a clean relative path inside the project. Accepts
## absolute paths that point inside the project root, normalizing them relative
## to the current working directory.
resolve_out_dir! : Str => Try(Str, _)
resolve_out_dir! = |given| {
	trimmed = given.drop_suffix("/")
	if trimmed.is_empty() or trimmed.contains("\\") {
		return Build.fail!("--out-dir must name a directory inside the project, not ${trimmed}.")
	}
	rel =
		if trimmed.starts_with("/") {
			cwd = Path.display(Env.cwd!()?).drop_suffix("/")
			canonical =
				match Path.utf8(cwd).canonicalize!() {
					Ok(real) => Path.display(real).drop_suffix("/")
					Err(_) => cwd
				}
			if trimmed.starts_with("${cwd}/") {
				trimmed.drop_prefix("${cwd}/")
			} else if trimmed.starts_with("${canonical}/") {
				trimmed.drop_prefix("${canonical}/")
			} else {
				return Build.fail!("--out-dir must name a directory inside the project, not ${trimmed}.")
			}
		} else {
			trimmed
		}
	parts = rel.split_on("/")
	if rel.is_empty() or rel == "." or rel.starts_with("/") or parts.contains("..") or parts.contains(".") or parts.contains("") {
		return Build.fail!("--out-dir must name a directory inside the project, not ${trimmed}.")
	}
	Ok(rel)
}

## Check the output directory before staging: never overwrite a file, and never
## replace a directory that holds files ./joy did not write.
check_output_target! : Str => Try({}, _)
check_output_target! = |out| {
	dir = Path.utf8(out)
	if dir.exists!() ?? False {
		if !(dir.is_dir!() ?? False) {
			return Build.fail!("${out} is a file, not a directory.")
		}
		entries = dir.list!()?
		if !entries.is_empty() and !(Path.utf8("${out}/.joy-output").is_file!() ?? False) {
			return Build.fail!("${out}/ holds files ./joy did not write, so it will not empty it. Move them, or name another --out-dir.")
		}
	}
	Ok({})
}

## Build into a staging directory so `out` stays live during compilation and
## intact if the build fails.
build_into_staging! : Str, Str, Build.Options, List(Str), List(Project.Bundle), [None, Some(Str)], { debug : Bool, opt : Str, server_opt : Str, jobs : Compile.Limit, public_dir : Str, client_url : Str } => Try({ assets : List(Str), public_files : List(Str) }, _)
build_into_staging! = |staging, out, options, roc, bundles, server, settings| {
	Path.utf8("${staging}/client").create_all!()?
	write_marker!(staging, { debug: settings.debug, opt: settings.opt, complete: False })?

	# The hashes are of the source files, so the build's copy of
	# generated/ exists before anything compiles, and the server and the
	# bundles all build against it.
	{ names: assets, sheets } = hash_assets!(settings.client_url)?
	public_files = files_below!(settings.public_dir)?
	replace = generated_for_build!(staging, bundles, assets, public_files, settings.client_url)?

	server_jobs =
		match server {
			Some(file) => {
				Path.utf8("${staging}/server").create_all!()?
				target =
					match options.server_target {
						Ok(given) => ["--target=${given}"]
						Err(NoValue) => []
					}
				args = ["build", "--opt=${settings.server_opt}"].concat(Build.specialize_flag(options.server_specialize)).concat(target).concat(if (Generated.used_by!(file)) replace else []).concat(roc)
				[
					{
						name: "server",
						file,
						output: "${staging}/server/${executable!("main")}",
						args,
						inputs: "",
						own_warnings_fail: True,
					},
				]
			}
			None => []
		}
	bundle_jobs = bundles.map_try!(
		|bundle| {
			Path.utf8("${staging}/client/${bundle.id}").create_all!()?
			args = Build.bundle_args(settings.opt, settings.debug, Build.specialize_flag(options.specialize).concat(if (Generated.used_by!(bundle.file)) replace else []).concat(roc))
			Ok({
				name: bundle.id,
				file: bundle.file,
				output: "${staging}/client/${bundle.id}/app.wasm",
				args,
				inputs: "",
				own_warnings_fail: True,
			})
		},
	)?
	count = (server_jobs.len() + bundle_jobs.len()).to_str()
	building =
		if bundles.is_empty() {
			"the server at --opt=${settings.server_opt}"
		} else {
			"${count} at --opt=${settings.opt}${if (server == None) "" else ", the server at --opt=${settings.server_opt}"}"
		}
	Stdout.line!("Building ${building}${Compile.at_a_time(settings.jobs)}")?
	# The server starts first, since it is usually the longest build.
	results = Compile.run_all!(server_jobs.concat(bundle_jobs), settings.jobs, |result, _done| Build.report!(result))?
	failed = results.keep_if(|result| result.outcome == Failed)
	if !failed.is_empty() {
		return Build.fail!("${failed.len().to_str()} of ${results.len().to_str()} builds failed, so ${out}/ is incomplete.")
	}

	names = name_bundles!(staging, bundles)?
	{ joy_name, runtime_name, effects_names } = write_joy_files!(staging, out, bundles, names, settings.debug)?

	reserved = ["joy.js", "runtime.js", runtime_name, joy_name].concat(effects_names).concat(bundles.map(|bundle| "${bundle.id}/"))
	copy_assets!(staging, out, reserved, assets, sheets)?
	public = copy_public!(staging, out, settings.public_dir, reserved.concat(assets.map(|(_, hashed)| hashed)), assets.map(|(plain, _)| plain), settings.client_url, [("joy.js", joy_name)].concat(assets), names)?
	write_assets_json!(staging, joy_name, runtime_name, names, assets, public)?
	write_marker!(staging, { debug: settings.debug, opt: settings.opt, complete: True })?
	Ok({ assets: assets.map(|(plain, _)| plain), public_files })
}

## Atomically swap a completed staging directory into `out`. Both live in the
## same parent directory, so renames stay on one filesystem.
swap_output! : Str, Str => Try({}, _)
swap_output! = |staging, out| {
	target = Path.utf8(out)
	staged = Path.utf8(staging)
	if target.exists!() ?? False {
		backup = Path.utf8("${out}.joy-old")
		_ = backup.delete_all!()
		target.rename!(backup)?
		match staged.rename!(target) {
			Ok({}) => {
				_ = backup.delete_all!()
				Ok({})
			}
			Err(err) => {
				_ = backup.rename!(target)
				Err(err)
			}
		}
	} else {
		staged.rename!(target)
	}
}

## The marker says ./joy owns the directory, and how it was built, so a test
## harness can check it before it starts a browser.
write_marker! : Str, { debug : Bool, opt : Str, complete : Bool } => Try({}, _)
write_marker! = |out, { debug, opt, complete }|
	Path.utf8("${out}/.joy-output").write_utf8!(
		JsonText.object([
			("written_by", JsonText.string("./joy build")),
			("debug", if (debug) "true" else "false"),
			("opt", JsonText.string(opt)),
			("complete", if (complete) "true" else "false"),
		]),
	)

## Give each bundle's wasm its hashed name, and return the names by id.
name_bundles! : Str, List(Project.Bundle) => Try(List((Str, Str)), _)
name_bundles! = |out, bundles|
	bundles.map_try!(
		|bundle| {
			plain = Path.utf8("${out}/client/${bundle.id}/app.wasm")
			digest = Crypt.hash_file!(plain, Sha256)?
			name = "${bundle.id}/app.${short_hash(digest)}.wasm"
			plain.rename!(Path.utf8("${out}/client/${name}"))?
			Ok((bundle.id, name))
		},
	)

short_hash : Str -> Str
short_hash = |digest| Str.from_utf8(Str.to_utf8(digest).take_first(8)) ?? digest

## Each file in assets/, by its name and the name with a hash of its
## content that a build gives it, and the text of each stylesheet with the
## files it names given their hashed names. A stylesheet is hashed after
## those files, so a changed font gives the stylesheet that names it a new
## name too.
hash_assets! : Str => Try({ names : List((Str, Str)), sheets : List((Str, Str)) }, _)
hash_assets! = |client_url| {
	files = files_below!("assets")?
	var $names = []
	for file in files {
		if !file.ends_with(".css") {
			digest =
				match Crypt.hash_file!(Path.utf8("assets/${file}"), Sha256) {
					Ok(hash) => hash
					Err(err) => return Project.could_not!("read assets/${file}", err)
				}
			$names = $names.append((file, with_hash(file, short_hash(digest))))
		}
	}
	var $waiting = files.keep_if(|file| file.ends_with(".css")).map_try!(|file| read_text!("assets/${file}").map_ok(|text| (file, text)))?
	var $sheets = []
	while !$waiting.is_empty() {
		waiting = $waiting
		ready = waiting.keep_if(|(file, text)| Stylesheet.references(text, file, client_url).all(|named| !waiting.any(|(other, _)| other == named)))
		if ready.is_empty() {
			return Build.fail!("These stylesheets import each other in a circle, so none of them can be named after the others: ${Str.join_with(waiting.map(|(file, _)| "assets/${file}"), ", ")}")
		}
		for (file, text) in ready {
			rewritten = Stylesheet.rewrite(text, file, client_url, $names)
			$names = $names.append((file, with_hash(file, short_hash(Crypt.hash!(Str.to_utf8(rewritten), Sha256)))))
			$sheets = $sheets.append((file, rewritten))
		}
		$waiting = waiting.drop_if(|(file, _)| ready.any(|(done, _)| done == file))
	}
	names = $names
	Ok({ names: files.keep_oks(|file| names.find_first(|(plain, _)| plain == file)), sheets: $sheets })
}

## Write generated/ as the repository keeps it, with plain names, and the
## build's copy, with hashed ones, when a header names the package, and
## return the roc flags that build against the copy.
generated_for_build! : Str, List(Project.Bundle), List((Str, Str)), List(Str), Str => Try(List(Str), _)
generated_for_build! = |out, bundles, assets, public, client_url|
	if !Generated.named!()? {
		Ok([])
	} else {
		plain = generated_package!(bundles, assets.map(|(file, _)| (file, file)), public, client_url)?
		_ = Generated.write!("generated", plain)?
		hashed = generated_package!(bundles, assets, public, client_url)?
		_ = Generated.write!("${out}/generated", hashed)?
		root = Path.display(Env.cwd!()?)
		Ok(["--replace-dep", "${root}/generated/main.roc", "${root}/${out}/generated/main.roc"])
	}

generated_package! : List(Project.Bundle), List((Str, Str)), List(Str), Str => Try(List((Str, Str)), _)
generated_package! = |bundles, assets, public, client_url|
	match Generated.files(bundles, assets, public, client_url) {
		Ok(files) => Ok(files)
		Err(SameTag(one, other)) => Build.fail!("The bundles ${one} and ${other} would both be ${Project.tag_of(one)} in generated/Bundle.roc. Rename one of them.")
		Err(NotATag(bundle)) => Build.fail!(Generated.not_a_tag(bundle))
	}

## Warn about paths in scripts, stylesheets and pages that will 404 from a
## build. An import between hashed files works in ./joy dev, which serves
## plain names, as a build leaves it as written. Only a stylesheet in assets/
## has its paths rewritten, and in a page only what HtmlPage reads. Files that
## are not UTF-8 are read as far as they can be, and one that cannot be read
## at all has already failed the build.
warn_about_paths! : List(Str), Str, List(Str), Str => {}
warn_about_paths! = |assets, public_dir, public_files, client_url| {
	kept = public_files.append("runtime.js")
	var $found = []
	for (dir, files) in [("assets", assets), (public_dir, public_files)] {
		for file in files {
			script = file.ends_with(".js") or file.ends_with(".mjs")
			page = dir != "assets" and (file.ends_with(".html") or file.ends_with(".htm"))
			if script or page or file.ends_with(".css") {
				text = Str.from_utf8_lossy(Path.utf8("${dir}/${file}").read_bytes!() ?? [])
				broken =
					if script {
						Reference.broken(Script.relative_imported(text), file, client_url, { kept, hashed: assets })
					} else if page {
						HtmlPage.unrewritten(text, file, client_url, assets.append("joy.js").map(|plain| (plain, plain))).map(|name| (name, InPage))
					} else if dir == "assets" {
						Reference.broken(Stylesheet.named(text), file, client_url, { kept: kept.concat(assets), hashed: [] })
					} else {
						Reference.broken(Stylesheet.named(text), file, client_url, { kept, hashed: assets })
					}
				verb = if (script) "imports" else "names"
				$found = $found.concat(broken.map(|(name, why)| ("  ${dir}/${file} ${verb} ${name}", why)))
			}
		}
	}
	if !$found.is_empty() {
		lines = $found.map(
			|(line, why)|
				match why {
					Hashed => "${line}, which a build gives a hashed name"
					InPage => "${line} where a build does not look, and gives the file a hashed name"
					Missing => "${line}, which is in neither assets/ nor ${public_dir}/"
				},
		)
		for_scripts = if ($found.any(|(_, why)| why == Hashed)) ["Bundle the script into one file, or keep all of its modules in ${public_dir}/, which keeps its names."] else []
		for_pages = if ($found.any(|(_, why)| why == InPage)) ["A build renames the paths in a page's src, href, srcset, poster and styles. Keep a file a script names in ${public_dir}/, which keeps its name."] else []
		Stderr.line!(Str.join_with(["Warning: these paths will 404 from a build:"].concat(lines).concat(for_scripts).concat(for_pages), "\n")) ?? {}
	}
}

## Copy assets/ into client/ under the hashed names, each stylesheet as
## [hash_assets!] rewrote it.
copy_assets! : Str, Str, List(Str), List((Str, Str)), List((Str, Str)) => Try({}, _)
copy_assets! = |dir, display_out, reserved, assets, sheets|
	assets.fold_try!(
		{},
		|_, (file, hashed)| {
			if taken(reserved, hashed) {
				return Build.fail!("assets/${file} would be written to ${hashed}, which ./joy writes itself.")
			}
			destination = Path.utf8("${dir}/client/${hashed}")
			create_parent!(destination)?
			match sheets.find_first(|(sheet, _)| sheet == file) {
				Ok((_, text)) => destination.write_utf8!(text)
				Err(_) => copy_file!("assets/${file}", destination, "${display_out}/client/${hashed}")
			}
		},
	)

## Copy public/ into client/ byte for byte, apart from HTML, where the paths
## to the files in `renames` get the hashed names and each bundle root its
## wasm, see HtmlPage.
copy_public! : Str, Str, Str, List(Str), List(Str), Str, List((Str, Str)), List((Str, Str)) => Try(List(Str), _)
copy_public! = |dir, display_out, public_dir, reserved, asset_files, client_url, renames, names| {
	files = files_below!(public_dir)?
	files.fold_try!(
		{},
		|_, file| {
			if taken(reserved, file) {
				return Build.fail!("${public_dir}/${file} is at a path ./joy writes itself.")
			}
			if asset_files.contains(file) {
				return Build.fail!("${file} is in both ${public_dir}/ and assets/, and one would silently win.")
			}
			destination = Path.utf8("${dir}/client/${file}")
			create_parent!(destination)?
			if file.ends_with(".html") or file.ends_with(".htm") {
				html = read_text!("${public_dir}/${file}")?
				destination.write_utf8!(HtmlPage.rewrite(html, file, client_url, renames, names))
			} else {
				copy_file!("${public_dir}/${file}", destination, "${display_out}/client/${file}")
			}
		},
	)?
	Ok(files)
}

read_text! : Str => Try(Str, [Exit(I32)])
read_text! = |path|
	match Path.utf8(path).read_utf8!() {
		Ok(text) => Ok(text)
		Err(err) => Project.could_not!("read ${path}", err)
	}

copy_file! : Str, Path.Path, Str => Try({}, [Exit(I32)])
copy_file! = |path, destination, display_dest|
	match Path.utf8(path).copy!(destination) {
		Ok(_) => Ok({})
		Err(err) => Project.could_not!("copy ${path} to ${display_dest}", err)
	}

taken : List(Str), Str -> Bool
taken = |reserved, path| reserved.any(|name| if (name.ends_with("/")) path.starts_with(name) else path == name)

with_hash : Str, Str -> Str
with_hash = |file, short|
	match file.split_last(".") {
		Ok({ before, after }) if !before.ends_with("/") and !before.is_empty() => "${before}.${short}.${after}"
		_ => "${file}.${short}"
	}

create_parent! : Path => Try({}, _)
create_parent! = |file|
	match Path.display(file).split_last("/") {
		Ok({ before, .. }) => Path.utf8(before).create_all!()
		Err(_) => Ok({})
	}

## Every file below `root`, by its path from `root` in byte order, links
## skipped.
files_below! : Str => Try(List(Str), _)
files_below! = |root|
	if Path.utf8(root).is_dir!() ?? False {
		files_in!(root, "").map_ok(|files| files.sort_with(Project.order))
	} else {
		Ok([])
	}

files_in! : Str, Str => Try(List(Str), _)
files_in! = |root, prefix| {
	folder = if (prefix.is_empty()) root else "${root}/${prefix}"
	entries =
		match Path.utf8(folder).list!() {
			Ok(found) => found
			Err(err) => return Project.could_not!("read ${folder}/", err)
		}
	entries.fold_try!(
		[],
		|found, entry| {
			name =
				match Path.display(entry).split_last("/") {
					Ok({ after, .. }) => after
					Err(_) => Path.display(entry)
				}
			relative = if (prefix.is_empty()) name else "${prefix}/${name}"
			match entry.type!()? {
				IsDir => Ok(found.concat(files_in!(root, relative)?))
				IsFile => Ok(found.append(relative))
				_ => Ok(found)
			}
		},
	)
}

write_assets_json! : Str, Str, Str, List((Str, Str)), List((Str, Str)), List(Str) => Try({}, _)
write_assets_json! = |out, joy_name, runtime_name, names, assets, public| {
	json = JsonText.object([
		("roots", JsonText.object([("joy", JsonText.string("client")), ("assets", JsonText.string("client")), ("public", JsonText.string("client"))])),
		("joy", JsonText.string(joy_name)),
		("runtime", JsonText.string(runtime_name)),
		("bundles", JsonText.object(names.map(|(id, name)| (id, JsonText.string(name))))),
		("assets", JsonText.object(assets.map(|(plain, hashed)| (plain, JsonText.string(hashed))))),
		("public", JsonText.array(public.map(JsonText.string))),
	])
	Path.utf8("${out}/assets.json").write_utf8!("${json}\n")
}
