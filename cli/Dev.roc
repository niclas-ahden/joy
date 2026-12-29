import pf.Cmd
import pf.Duration
import pf.Env
import pf.Events
import pf.Http
import pf.Monotonic
import pf.OsStr
import pf.Path
import pf.Server
import pf.Signal
import pf.Sse
import pf.Stderr
import pf.Stdout
import pf.Utc
import pf.Watch
import http.Request
import http.Response
import weaver.Cli
import weaver.Opt
import weaver.SubCmd
import Args
import Build
import Compile
import Generated
import CustomEffects
import JsonText
import Project

## `./joy dev`: build every bundle, rebuild exactly the bundles a change
## reaches, and serve or start what the project needs, until Ctrl-C.
##
## Bundles build into .joy/dev/, never dist/, at --opt=size unless --opt
## says otherwise. Each build
## writes the files it read through roc's --watch-inputs-file, which is how a
## change finds the bundles and servers it reaches. A build goes to a staging
## folder first, and only a clean one replaces what pages load.
##
## Bundles build against a copy of the platform that links the host for hot
## reloading (see `joy_hot` in host.rs), unless --no-hot says to build what
## ships. roc's --replace-dep puts the copy in the platform's place.
##
## Open pages hear about builds from the dev server's event stream, which the
## development runtime.js listens to (see www/hot.js): `hello` on connect,
## `reload` after a bundle's rebuild, `server` after a server's, `failed` with
## roc's report, `fixed`, and `asset` when a file in public/ or assets/
## changes. `reload` and `server` wait until every build a save reached has
## finished, so a page never reloads into a new server with an old bundle.
Dev :: [].{

	## The options of `./joy dev`.
	Options : {
		jobs : Try(Str, [NoValue]),
		serve_files : Bool,
		port : Try(Str, [NoValue]),
		events_port : Try(Str, [NoValue]),
		host : Try(Str, [NoValue]),
		server : List(Str),
		no_server : Bool,
		proxy : List(Str),
		mount : List(Str),
		mount_download : List(Str),
		client_url : Try(Str, [NoValue]),
		public_dir : Str,
		poll : Bool,
		no_hot : Bool,
		watch : List(Str),
		opt : Try(Str, [NoValue]),
		stack_size : Try(Str, [NoValue]),
		specialize : Try(Str, [NoValue]),
		server_specialize : Try(Str, [NoValue]),
	}

	## `./joy dev` as a weaver subcommand, which also writes its --help.
	command : (Dev.Options -> command) -> SubCmd.SubcommandParserConfig(command)
	command = |wrap|
		SubCmd.finish(
			{
				port: Opt.maybe(named("port", "port", "Port to serve the pages on, with --serve-files or when there is no server. (default: 8000 or the next free port, $JOY_PORT)")),
				host: Opt.maybe(named("host", "host", "Address to listen on. (default: localhost, $JOY_HOST)")),
				server: Opt.list(named("server", "file", "Start this server instead of server/main.roc. Repeatable.")),
				no_server: Opt.flag({ short: "", long: "no-server", help: "Don't start a server. ./joy serves the pages." }),
				serve_files: Opt.flag({ short: "", long: "serve-files", help: "Serve the files in client/ from ./joy and forward every other request to your server, like a CDN in production. Your server listens on $PORT, picked by ./joy if unset. ($JOY_SERVE_FILES=1)" }),
				proxy: Opt.list(named("proxy", "rule", "Forward requests to another server. RULE is PATH=URL, like /api=http://localhost:3000. Repeatable. ($JOY_PROXY, space-separated)")),
				mount: Opt.list(named("mount", "rule", "Serve a folder, for files a file server holds in production. RULE is PATH=DIR, like /uploads=uploads. Creates DIR if it is missing. Repeatable. ($JOY_MOUNT, space-separated)")),
				mount_download: Opt.list(named("mount-download", "rule", "Same as --mount, but serve each file as a download. Repeatable. ($JOY_MOUNT_DOWNLOAD, space-separated)")),
				client_url: Opt.maybe(named("client-url", "url", "URL to serve client/ under. (default: /, $JOY_CLIENT_URL)")),
				public_dir: Opt.single({ short: "", long: "public-dir", help: "Folder of files to serve unchanged. (default: public)", type: "dir", parser: text_value, default: Value("public") }),
				watch: Opt.list(named("watch", "cmd", "Run this shell command alongside the builds, like a CSS compiler that writes to assets/. Repeatable.")),
				poll: Opt.flag({ short: "", long: "poll", help: "Check for changes on a timer. Use it when saving a file doesn't start a rebuild." }),
				no_hot: Opt.flag({ short: "", long: "no-hot", help: "Turn off hot reloading. Build the bundles as ./joy build does and reload the whole page after each rebuild. Use it to rule out hot reloading as the cause of a bug." }),
				events_port: Opt.maybe(named("events-port", "port", "Port the page connects to for hot reloading. (default: the last one used, or a free one, $JOY_EVENTS_PORT)")),
				jobs: Opt.maybe(named("jobs", "n", "Run at most N builds at once. (default: all at once)")),
				opt: Opt.maybe(named("opt", "level", "roc --opt for the bundles: size, speed or dev. (default: size, $JOY_OPT)")),
				stack_size: Opt.maybe(named("stack-size", "bytes", "The bundles' wasm stack size in bytes (roc --wasm-stack-size). (default: 1048576, $JOY_STACK_SIZE)")),
				specialize: Opt.maybe_str({ short: "", long: "specialize", help: "roc --specialize for the bundles: yes or no. (default: roc's, $JOY_SPECIALIZE)" }),
				server_specialize: Opt.maybe_str({ short: "", long: "server-specialize", help: "roc --specialize for the servers: yes or no. (default: roc's, $JOY_SERVER_SPECIALIZE)" }),
			}.Cli,
			{
				name: "dev",
				description: "Build the bundles and the server, rebuild them when you save, and serve the app with hot reloading until Ctrl-C. Arguments after -- go to roc.",
				mapper: wrap,
			},
		)

	## An option that takes a string, shown in --help as `--<long> <VALUE>`
	## instead of weaver's `STR`.
	named = |long, value, help| {
		short: "",
		long,
		help,
		type: value,
		parser: text_value,
	}

	## An option's value as it was typed.
	text_value = |arg|
		match arg.to_str() {
			Ok(text) => Ok(text)
			Err(_) => Err(InvalidUtf8)
		}

	## Run with `options`, and `roc` given to every roc build as it is.
	run! : Dev.Options, List(Str) => Try({}, _)
	run! = |options, roc| {
		Signal.catch!([Interrupt])?
		match Dev.start!(options, roc) {
			# Ctrl-C before the first builds are ready.
			Err(Interrupted) => stopped!()
			outcome => outcome
		}
	}

	## [run!] once Ctrl-C is caught.
	start! : Dev.Options, List(Str) => Try({}, _)
	start! = |options, roc| {
		jobs = Build.parse_jobs!(Args.given(options.jobs))?
		root = Project.slashed!(Path.display(Env.cwd!()?))

		{ bundles, .. } = Project.find!()?
		servers =
			if options.no_server {
				[]
			} else {
				match options.server {
					[] =>
						match Project.server!() {
							Some(file) => [file]
							None => []
						}
					given => given
				}
			}
		if bundles.is_empty() and servers.is_empty() {
			return Build.fail!("There are no bundles under client/ and no server, so there is nothing to run.")
		}
		host = setting!(Args.given(options.host), "JOY_HOST") ?? "localhost"
		match already_running!(root, host, Args.given(options.events_port)) {
			Running("") => return Build.fail!("./joy dev is already running in this project. Use that one, or stop it first.")
			Running(pages) => return Build.fail!("./joy dev is already running in this project, on ${pages}. Use that one, or stop it first.")
			NotRunning => {}
		}
		Build.need_roc!()?
		Build.check_releases!(bundles)?
		Build.ensure_hosts!(bundles)?
		Build.fetch_release!(bundles)?
		for dir in [".joy/dev/client", ".joy/dev/inputs", ".joy/dev/staging", ".joy/dev/servers"] {
			Path.utf8(dir).create_all!()?
		}
		write_status!("Preparing the builds")?
		_ = Path.utf8(running_file).delete!()
		bundle_opt = setting!(Args.given(options.opt), "JOY_OPT") ?? "size"
		bundle_stack_size = Build.parse_stack_size!(Args.given(options.stack_size))?
		specialize! = |given, variable| Build.specialize_flag(setting!(Args.given(given), variable).map_err(|_| NoValue))
		bundle_roc = specialize!(options.specialize, "JOY_SPECIALIZE").concat(if (options.no_hot) [] else hot_platform!(bundles, root)?).concat(roc)
		server_roc = specialize!(options.server_specialize, "JOY_SERVER_SPECIALIZE").concat(roc)

		events = Events.new!({})
		session = Utc.to_millis_since_epoch(Utc.now!()).to_str()
		events.set_greeting!([hello(session, 0)])
		public_dir = options.public_dir.drop_suffix("/")
		client_url = Build.client_url!(Args.given(options.client_url))
		# With --serve-files a proxy or a CDN serves the files in production and
		# forwards the rest to the server, and ./joy dev plays that part.
		# Without it the server serves its own files.
		serve_files = !servers.is_empty() and (options.serve_files or switch!("JOY_SERVE_FILES")?)
		if serve_files and servers.len() > 1 {
			return Build.fail!("--serve-files passes the pages to one server, and there are ${servers.len().to_str()}.")
		}
		given_port =
			match Env.var_str!(OsStr.from_str("PORT")) {
				Ok(value) => Some(parse_port!(value)?)
				Err(_) => None
			}
		server_port =
			match given_port {
				None if serve_files => Some(free_port!({})?)
				other => other
			}
		server_url =
			match server_port {
				Some(port) if serve_files => Some("http://127.0.0.1:${port.to_str()}")
				_ => None
			}
		behind =
			match server_url {
				Some(url) => [("/", url)]
				None => []
			}
		server_env =
			match server_port {
				Some(port) if serve_files => [("PORT", port.to_str())]
				_ => []
			}
		proxies = options.proxy.concat(setting_words!("JOY_PROXY")).map_try!(parse_proxy!)?.concat(behind)
		mounts = start_mounts!(
			options.mount.concat(setting_words!("JOY_MOUNT")).map_try!(|given| parse_mount!("--mount", given))?.map(|(prefix, dir)| { prefix, dir, download: False }),
			options.mount_download.concat(setting_words!("JOY_MOUNT_DOWNLOAD")).map_try!(|given| parse_mount!("--mount-download", given))?.map(|(prefix, dir)| { prefix, dir, download: True }),
		)?
		roots = ["client", "public", "assets"].keep_if_try!(|name| Ok(Path.utf8(root_dir(name, public_dir)).is_dir!() ?? False))?
		# The dev server is the front door when no server serves the pages, or
		# when it forwards to one or serves a folder. With --no-server the
		# project's own server runs on its own, so the dev server only sends
		# events.
		no_server = options.no_server
		front_door = (servers.is_empty() and !no_server) or !proxies.is_empty() or !mounts.is_empty()
		# Without the front door the pages are the project's server's, on $PORT
		# when that is set.
		own_pages =
			match given_port {
				Some(port) if !front_door => "http://${host}:${port.to_str()}/"
				_ => ""
			}
		site = { root, pages: own_pages, client_url, public_dir, roots, proxies, mounts, server_url, fallback: servers.is_empty() and !no_server }
		dev_server = start_dev_server!(options, host, events, site, front_door)?
		dev_port = dev_server.port()
		# A browser opens 6 connections to a port, and every open page holds one
		# for its events, so on the port of the pages a few tabs would leave the
		# page being opened waiting for a connection.
		events_port =
			if front_door {
				events_site = { ..site, pages: "http://${host}:${dev_port.to_str()}/", roots: [], proxies: [], mounts: [], server_url: None, fallback: False }
				start_dev_server!(options, host, events, events_site, False)?.port()
			} else {
				dev_port
			}
		if front_door {
			Stdout.line!("Starting on http://${host}:${dev_port.to_str()}/")?
			match server_port {
				Some(port) if serve_files => Stdout.line!("  the files under ${client_url} from the builds, and everything else from the server on ${port.to_str()}")?
				_ => {}
			}
			for mount in mounts {
				Stdout.line!("  the files under ${mount.prefix} from ${mount.dir}")?
			}
		} else {
			Stdout.line!("The dev server sends events on http://${host}:${dev_port.to_str()}/.joy/events")?
		}

		write_dev_files!(bundles, events_port, public_dir, client_url)?
		names = servers.map(server_name)
		bundle_jobs = bundles.map(|bundle| bundle_job(bundle, bundle_opt, bundle_stack_size, bundle_roc))
		server_jobs = servers.map(|file| server_job(file, server_name(file), server_roc))
		# Watch before building, so a file saved while the first builds run is
		# not lost. The folders the builds read are known once they have run.
		before = watch_config!(root, bundles, servers, public_dir, options.poll)?
		watch = Watch.start!({ folders: before.folders, trees: before.trees, skip: before.skip, poll: before.poll })?
		watchers = options.watch.map_try!(start_watcher!)?
		total = (bundle_jobs.len() + server_jobs.len()).to_str()
		Stdout.line!("Building ${total}${Compile.at_a_time(jobs)}")?
		write_status!("Building: 0 of ${total} done")?
		results = Compile.run_all!(
			server_jobs.concat(bundle_jobs),
			jobs,
			|result, done| {
				_ = handle_result!(with_custom_effects!(bundles, result), events, session, 0)?
				write_status!("Building: ${done.to_str()} of ${total} done")
			},
		)?.map_try!(|result| Ok(with_custom_effects!(bundles, result)))?
		failed = results.keep_if(|result| result.outcome == Failed).map(|result| { name: result.job.name, log: result.log })
		# The first builds are build 1. A page that opened while they ran heard
		# build 0 and found no wasm to mount, so it hears of build 1 and loads
		# again. The greeting goes first, so a page that connects in between
		# still hears of a failure, if twice.
		greet!(events, session, 1, failed)
		_ = events.publish!(hello(session, 1))
		for broken in failed {
			_ = events.publish!(report(broken.name, broken.log))
		}
		var $children = []
		for name in names {
			if failed.any(|broken| broken.name == name) {
				write_status!(did_not_build)?
			} else {
				$children = $children.append(start_server!(root, name, server_env)?)
			}
		}

		pages_url =
			match server_port {
				Some(port) if !front_door => "http://${host}:${port.to_str()}/"
				_ => "http://${host}:${dev_port.to_str()}/"
			}
		# The folders the builds read are watched before the pages are said to
		# be ready, so that a save right after that line is not lost.
		watched = watch_config!(root, bundles, servers, public_dir, options.poll)?
		watch.set!({ folders: watched.folders, trees: watched.trees, skip: watched.skip, poll: watched.poll })?
		# A server's pages are ready once it answers, see check_server!. Without
		# one they are ready now.
		if names.is_empty() and front_door {
			Stdout.line!("Ready on ${pages_url}")?
		}
		check =
			match server_port {
				Some(port) if port != 0 and !names.is_empty() => if ($children.is_empty()) Waiting(port) else Pending({ port, since: Monotonic.now!() })
				_ => Done
			}
		outcome = loop!({
			root,
			bundles,
			servers,
			names,
			public_dir,
			events,
			session,
			build: 1,
			failed,
			landed: [],
			scripts: Same,
			events_port,
			queued: [],
			compile: { queue: [], running: [], done: [] },
			children: $children,
			watchers,
			server_env,
			client_url,
			serve_files,
			pages_url,
			check,
			watch,
			poll: options.poll,
			jobs,
			roc: server_roc,
			bundle_opt,
			bundle_stack_size,
			bundle_roc,
		})
		for child in $children.concat(watchers) {
			child.process.close!() ?? {}
		}
		Server.stop!(dev_server)
		outcome
	}
}

DevState : {
	root : Str,
	bundles : List(Project.Bundle),
	servers : List(Str),
	names : List(Str),
	public_dir : Str,
	events : Events,
	session : Str,
	build : U64,
	failed : List({ name : Str, log : Str }),

	## The builds that finished clean since open pages last heard, see
	## tell_pages!.
	landed : List(Str),

	## Whether the JavaScript beside a module changed since open pages last
	## loaded, see react!.
	scripts : [Same, Changed],
	events_port : U16,
	queued : List(Str),
	compile : Compile.State,
	children : List(Started),

	## The --watch commands.
	watchers : List(Started),

	## What a started server gets in its environment besides ./joy's own.
	server_env : List((Str, Str)),
	client_url : Str,
	serve_files : Bool,

	## Where the pages are, for the line that says they are ready.
	pages_url : Str,

	## The server on $PORT, before it starts and while ./joy waits for it to
	## answer, see check_server!.
	check : [Waiting(U16), Pending({ port : U16, since : Monotonic }), Done],
	watch : Watch,
	poll : Bool,
	jobs : Compile.Limit,
	roc : List(Str),

	## What a bundle's build gets: its --opt, wasm stack size, and flags on top of its own.
	bundle_opt : Str,
	bundle_stack_size : U64,
	bundle_roc : List(Str),
}

## A server ./joy started, and the part of a line it has printed so far.
Started : { name : Str, process : Cmd.Child, pending : Str, ended : Bool }

loop! : DevState => Try({}, _)
loop! = |initial| {
	var $state = initial
	var $stopped = False
	while !$stopped {
		# Ctrl-C interrupts whichever effect runs when it comes, the watch or
		# one of a build's.
		match turn!($state) {
			Ok(next) => {
				$state = next
			}
			Err(Interrupted) => {
				$stopped = True
			}
			Err(err) => return Err(err)
		}
	}
	stopped!()
}

stopped! : () => Try({}, _)
stopped! = || {
	# Acknowledge Ctrl-C, or every effect after it is interrupted too.
	_ = Signal.poll!()
	Stdout.line!("Stopped")?
	Ok({})
}

## One turn of [loop!]: wait for changes, then move the builds and the
## servers along.
turn! : DevState => Try(DevState, _)
turn! = |state| {
	busy = !state.compile.running.is_empty() or !state.compile.queue.is_empty()
	timeout = if (busy) Duration.millis(50) else Duration.millis(250)
	changes = state.watch.next!({ timeout: timeout })?
	var $state = react!(state, changes)?
	$state = step_builds!($state)?
	after_exit = "./joy starts it again after the next build."
	children = $state.children.map_try!(|child| forward_output!(child, after_exit))?
	if children.any(|child| child.ended) and !$state.children.any(|child| child.ended) {
		write_status!("The server exited. ${after_exit}")?
	}
	if children.all(|child| child.ended) and !$state.children.all(|child| child.ended) {
		_ = Path.utf8(running_file).delete!()
	}
	$state = { ..$state, children }
	$state = { ..$state, watchers: $state.watchers.map_try!(|child| forward_output!(child, "./joy does not start it again."))? }
	check_server!($state)
}

## Queue the builds the changes reach, and tell pages about changed files in
## public/ and assets/.
react! : DevState, List(Watch.Change) => Try(DevState, _)
react! = |state, changes| {
	changed = changes.map_try!(|change| Ok({ kind: change.kind, path: Project.slashed!(Path.display(change.path)) }))?
	paths = changed.map(|change| change.path)
	var $state = state
	# A bundle that appears or disappears changes the list of bundles.
	if paths.any(|path| path.starts_with("${state.root}/client/") and path.ends_with(".roc")) {
		$state = rediscover!($state)?
	}
	# A file that appears or disappears in assets/ or the public folder changes
	# assets.json and generated/. Its pages reload when what reads them rebuilds.
	if changed.any(|change| change.kind != Modified and [state.public_dir, "assets"].any(|dir| change.path.starts_with("${state.root}/${dir}/"))) {
		write_dev_files!($state.bundles, 0, state.public_dir, state.client_url)?
	}
	for path in paths {
		for prefix in [state.public_dir, "assets"] {
			if path.starts_with("${state.root}/${prefix}/") {
				file = path.drop_prefix("${state.root}/${prefix}/")
				_ = state.events.publish!(Sse.Event.named("asset", [file]))
				Stdout.line!("${prefix}/${file} changed")?
			}
		}
	}
	# A bundle that failed builds again on any save under client/: roc may
	# have stopped before it read the file that was wrong.
	in_client = paths.any(|path| path.starts_with("${state.root}/client/"))
	current = $state
	reached = $state.bundles.map(|bundle| bundle.id).concat($state.names).keep_if_try!(
		|name| Ok(inputs_reach!(name, paths) or (in_client and current.failed.any(|broken| broken.name == name) and current.bundles.any(|bundle| bundle.id == name))),
	)?
	# The JavaScript beside a module, for the custom effects it calls, is part of
	# runtime.js. roc reads none of it, so no build's inputs name it. Every
	# bundle builds again, as the change can give an effect its JavaScript
	# or take it away, and the pages start over on the new runtime.js.
	scripts = paths.keep_if_try!(|path| Ok(path.ends_with(".js") and (Path.utf8("${path.drop_suffix(".js")}.roc").is_file!() ?? False)))?
	every = if (scripts.is_empty()) reached else $state.bundles.map(|bundle| bundle.id).concat(reached)
	if !scripts.is_empty() {
		for path in scripts {
			Stdout.line!("${path.drop_prefix("${state.root}/")} changed")?
		}
		match Build.dev_runtime!($state.bundles, state.events_port) {
			Ok(made) => {
				write_runtime!(made)?
				$state = { ..$state, scripts: Changed }
			}
			# Said already, and the next save tries again.
			Err(_) => {}
		}
	}
	var $queued = $state.queued
	for name in every {
		if !$queued.contains(name) {
			$queued = $queued.append(name)
		}
	}
	Ok({ ..$state, queued: $queued })
}

## Find the bundles again, build the new ones and forget the removed ones.
rediscover! : DevState => Try(DevState, _)
rediscover! = |state| {
	{ bundles, .. } = Project.find!()?
	old_ids = state.bundles.map(|bundle| bundle.id)
	new_ids = bundles.map(|bundle| bundle.id)
	for id in old_ids {
		if !new_ids.contains(id) {
			_ = Path.utf8(".joy/dev/client/${id}").delete_all!()
			Stdout.line!("${id} is no longer a bundle")?
		}
	}
	added = new_ids.keep_if(|id| !old_ids.contains(id))
	write_dev_files!(bundles, 0, state.public_dir, state.client_url)?
	Ok({ ..state, bundles, queued: state.queued.concat(added.keep_if(|id| !state.queued.contains(id))) })
}

## Start the queued builds that are not running already, and handle the ones
## that finished.
step_builds! : DevState => Try(DevState, _)
step_builds! = |state| {
	running_names = state.compile.running.map(|running| running.job.name)
	# A build that waits for its turn reads the files when it starts, so a
	# change that reaches it meanwhile needs no build of its own. Two builds
	# of one name at once would write the same file.
	waiting_names = state.compile.queue.map(|job| job.name)
	ready = state.queued.keep_if(|name| !running_names.contains(name) and !waiting_names.contains(name))
	waiting = state.queued.keep_if(|name| running_names.contains(name))
	jobs = ready.keep_oks(|name| job_for(state, name))
	compile = Compile.step!({ ..state.compile, queue: state.compile.queue.concat(jobs), done: [] }, state.jobs)?
	var $state = { ..state, compile, queued: waiting }
	for built in compile.done {
		result = with_custom_effects!($state.bundles, built)
		build = $state.build + 1
		outcome = handle_result!(result, $state.events, $state.session, build)?
		was_failing = $state.failed.any(|broken| broken.name == result.job.name)
		match outcome {
			Built => {
				landed = if ($state.landed.contains(result.job.name)) $state.landed else $state.landed.append(result.job.name)
				$state = { ..$state, build, failed: $state.failed.drop_if(|broken| broken.name == result.job.name), landed }
				if $state.names.contains(result.job.name) {
					$state = restart_server!($state, result.job.name)?
				}
				greet!($state.events, $state.session, build, $state.failed)
				if was_failing {
					_ = $state.events.publish!(Sse.Event.named("fixed", [result.job.name]))
					{}
				}
			}
			Failed => {
				failed = $state.failed.drop_if(|broken| broken.name == result.job.name).append({ name: result.job.name, log: result.log })
				$state = { ..$state, failed }
				if $state.names.contains(result.job.name) {
					write_status!(did_not_build)?
				}
				greet!($state.events, $state.session, $state.build, failed)
				_ = $state.events.publish!(report(result.job.name, result.log))
				{}
			}
		}
	}
	if compile.running.is_empty() and compile.queue.is_empty() and $state.queued.is_empty() {
		$state = tell_pages!($state)
	}
	if !compile.done.is_empty() {
		# The builds may read other files now, so the watch follows them.
		watched = watch_config!($state.root, $state.bundles, $state.servers, $state.public_dir, $state.poll)?
		$state.watch.set!({ folders: watched.folders, trees: watched.trees, skip: watched.skip, poll: watched.poll })?
	}
	Ok($state)
}

## Tell open pages about the builds that landed, once none is left to come. A
## bundle's apps take the new build in place. After a server's, the pages ask it
## for their markup again, which brings the new bundles along, so a bundle that
## landed with it needs no event of its own.
tell_pages! : DevState => DevState
tell_pages! = |state| {
	# A bundle whose newest build failed keeps the build its pages run. An
	# older build of it that landed meanwhile would take roc's report off the
	# page for code that is not what the file says.
	landed = state.landed.drop_if(|name| state.failed.any(|broken| broken.name == name))
	servers = landed.keep_if(|name| state.names.contains(name))
	# With the build the page is at once it has taken this, as `hello` names
	# it, so a page that reconnects knows whether it missed one.
	now = "${state.session}-${state.build.to_str()}"
	# A page reads runtime.js when it loads, so it takes a new one by loading
	# again. It starts over there: what it was told so far came from the
	# JavaScript before.
	told =
		match landed {
			[name, ..] if state.scripts == Changed => {
				_ = state.events.publish!(Sse.Event.named("runtime", [name, now]))
				Told
			}
			_ => {
				for name in if (servers.is_empty()) landed else servers {
					event = if (servers.is_empty()) "reload" else "server"
					_ = state.events.publish!(Sse.Event.named(event, [name, now]))
				}
				if (servers.is_empty()) Untold else Told
			}
		}
	{ ..state, landed: [], scripts: if (told == Told) Same else state.scripts }
}

job_for : DevState, Str -> Try(Compile.Job, [Gone])
job_for = |state, name|
	match state.bundles.find_first(|bundle| bundle.id == name) {
		Ok(bundle) => Ok(bundle_job(bundle, state.bundle_opt, state.bundle_stack_size, state.bundle_roc))
		Err(_) =>
			match state.servers.find_first(|file| server_name(file) == name) {
				Ok(file) => Ok(server_job(file, name, state.roc))
				Err(_) => Err(Gone)
			}
	}

## A bundle's build, failed after all when it calls an effect that has no
## JavaScript (see CustomEffects), with that as its report.
## roc cannot tell, and the page would find out one call at a time.
with_custom_effects! : List(Project.Bundle), Compile.Result => Compile.Result
with_custom_effects! = |bundles, result|
	if result.outcome != Built or !bundles.any(|bundle| bundle.id == result.job.name) {
		result
	} else {
		match Path.utf8(result.job.output).read_bytes!() {
			Ok(wasm) =>
				match CustomEffects.check!(bundles, [wasm]) {
					Ok({}) => result
					Err(Problems(what)) => { ..result, outcome: Failed, log: what }
				}

			Err(_) => result
		}
	}

## Put a clean build in place and report either outcome.
handle_result! : Compile.Result, Events, Str, U64 => Try([Built, Failed], _)
handle_result! = |result, _events, _session, _build|
	match result.outcome {
		Built => {
			served = served_path(result.job)
			match served.split_last("/") {
				Ok({ before, .. }) => Path.utf8(before).create_all!()?
				Err(_) => {}
			}
			# Windows refuses to replace the file of a program that runs, but
			# lets it be renamed: the server goes on from the old build's new
			# name until it restarts on this one.
			if result.job.output.starts_with(".joy/dev/staging/servers/") {
				_ = Path.utf8("${served}.old").delete!()
				_ = Path.utf8(served).rename!(Path.utf8("${served}.old"))
			}
			Path.utf8(result.job.output).rename!(Path.utf8(served))?
			# What this build read stays known while a later one fails.
			match Path.utf8(result.job.inputs).read_bytes!() {
				Ok(inputs) => Path.utf8("${result.job.inputs}.kept").write_bytes!(inputs) ?? {}
				Err(_) => {}
			}
			if result.warnings.is_empty() {
				Stdout.line!("  built ${result.job.name}")?
			} else {
				# ./joy dev never fails on a warning: it is usually code still
				# being written.
				Stdout.line!("  built ${result.job.name}, with warnings:\n${result.log}")?
			}
			Ok(Built)
		}
		Failed => {
			Stderr.line!("  ${result.job.name} failed:\n${result.log}")?
			Ok(Failed)
		}
	}

## Where pages and the server start find a clean build.
served_path : Compile.Job -> Str
served_path = |job| job.output.replace_first(".joy/dev/staging/", ".joy/dev/")

bundle_job : Project.Bundle, Str, U64, List(Str) -> Compile.Job
bundle_job = |bundle, opt, stack_size, roc| {
	name: bundle.id,
	file: bundle.file,
	output: ".joy/dev/staging/client/${bundle.id}/app.wasm",
	args: Build.bundle_args(opt, False, stack_size, roc),
	inputs: ".joy/dev/inputs/${safe_name(bundle.id)}",
	own_warnings_fail: False,
}

## A server builds at --opt=dev, roc's own backend: seconds where an LLVM
## build of a large server takes minutes.
server_job : Str, Str, List(Str) -> Compile.Job
server_job = |file, name, roc| {
	name,
	file,
	output: ".joy/dev/staging/servers/${name}/main",
	args: ["build", "--opt=dev"].concat(roc),
	inputs: ".joy/dev/inputs/${safe_name(name)}",
	own_warnings_fail: False,
}

server_name : Str -> Str
server_name = |file|
	if file == "server/main.roc" {
		"server"
	} else {
		file.drop_suffix(".roc").replace_each("/", "-")
	}

safe_name : Str -> Str
safe_name = |name| "${name.replace_each("/", "__")}.inputs"

## The files a build read, and the ones its last clean build read. A build
## that fails early, on a package that does not load, has read few of its
## files, and the one to put right is among those of the build before.
inputs_of! : Str => List(Str)
inputs_of! = |name| {
	file = ".joy/dev/inputs/${safe_name(name)}"
	inputs_in!(file).concat(inputs_in!("${file}.kept"))
}

## The paths in a file roc wrote for --watch-inputs-file: a magic line, then
## a path and its state, each ended by a zero byte.
inputs_in! : Str => List(Str)
inputs_in! = |file|
	match Path.utf8(file).read_bytes!() {
		Ok(bytes) =>
			bytes
				.split_on(0)
				.drop_first(1)
				.map_with_index(|part, index| (part, index))
				.keep_if(|(_, index)| index % 2 == 0)
				.map(|(part, _)| Str.from_utf8_lossy(part))
				.keep_if(|path| !path.is_empty())
				.map_try!(|path| Ok(Project.slashed!(path)))
				?? []
		Err(_) => []
	}

inputs_reach! : Str, List(Str) => Bool
inputs_reach! = |name, paths| {
	inputs = inputs_of!(name)
	paths.any(|path| inputs.contains(path) or inputs.any(|input| !Project.is_absolute(input) and path.ends_with("/${input}")))
}

## What to watch: the folders of every file a build read, apart from roc's
## package cache, and client/, public/ and assets/ whole.
watch_config! : Str, List(Project.Bundle), List(Str), Str, Bool => Try({ folders : List(Path), trees : List(Path), skip : List(Str), poll : [OsEvents, Every(Duration)] }, _)
watch_config! = |root, bundles, servers, public_dir, poll| {
	names = bundles.map(|bundle| bundle.id).concat(servers.map(server_name))
	cache = Project.slashed!(Project.package_cache!())
	folders =
		names
			.map_try!(|name| Ok(inputs_of!(name)))?
			.join()
			.map(|input| if (Project.is_absolute(input)) input else "${root}/${input}")
			.keep_oks(folder_of)
			.keep_if(|folder| !folder.contains("/.cache/roc/packages") and !folder.starts_with(cache) and !folder.starts_with("${root}/.joy") and !folder.starts_with("${root}/client") and !folder.starts_with("${root}/${public_dir}") and !folder.starts_with("${root}/assets"))
	distinct = folders.fold([], |seen, folder| if (seen.contains(folder)) seen else seen.append(folder))
	existing = distinct.keep_if_try!(|folder| Ok(Path.utf8(folder).is_dir!() ?? False))?
	trees = ["client", public_dir, "assets"].keep_if_try!(|dir| Ok(Path.utf8(dir).is_dir!() ?? False))?
	Ok({
		folders: existing.map(Path.utf8),
		trees: trees.map(|dir| Path.utf8("${root}/${dir}")),
		skip: [".git", "dist", ".joy", "node_modules"],
		poll: if (poll) Every(Duration.millis(500)) else OsEvents,
	})
}

folder_of : Str -> Try(Str, [NoFolder])
folder_of = |file|
	match file.split_last("/") {
		Ok({ before, .. }) if !before.is_empty() => Ok(before)
		_ => Err(NoFolder)
	}

## What the dev server answers besides its event stream: the files under
## `client_url`, from the dev builds, assets/ and the public folder, the
## paths of each --proxy forwarded to its backend, and, with `fallback`,
## index.html for a page path, as a single-page app needs. `server_url` is the
## project's server when one sits behind the dev server, which then answers
## for it while it is not up, see server_down!.
Site : {
	## The project's folder and where its pages are, for a second ./joy dev
	## that asks who is running, see already_running!.
	root : Str,
	pages : Str,
	client_url : Str,
	public_dir : Str,
	roots : List(Str),
	proxies : List((Str, Str)),
	mounts : List(Mount),
	server_url : [Some(Str), None],
	fallback : Bool,
}

## A folder served under a path, and `root`, its name among the server's roots.
Mount : { prefix : Str, dir : Str, root : Str, download : Bool }

## The dev server: the event stream, with CORS for pages another origin
## serves, and the files and proxies of `site`. As the front door it takes
## --port, 8000 or the next free one. For the events alone it takes the port it
## had last time, or one the system picks.
start_dev_server! : Dev.Options, Str, Events, Site, Bool => Try(Server, _)
start_dev_server! = |options, host, events, site, front_door| {
	if front_door {
		first = parse_port!(setting!(Args.given(options.port), "JOY_PORT") ?? "8000")?
		bind_from!(host, first, 100, events, site)
	} else {
		remembered = Path.utf8(".joy/events-port").read_utf8!() ?? "0"
		port = parse_port!(setting!(Args.given(options.events_port), "JOY_EVENTS_PORT") ?? remembered.trim())?
		server =
			match bind_from!(host, port, 0, events, site) {
				Ok(started) => started
				# The remembered port was taken meanwhile. Ask for another.
				Err(_) if port != 0 => bind_from!(host, 0, 0, events, site)?
				Err(err) => return Err(err)
			}
		Path.utf8(".joy/events-port").write_utf8!(server.port().to_str())?
		Ok(server)
	}
}

## Whether a ./joy dev is running in this project already, and where its
## pages are when it says. Two would build into the same .joy/dev, and each
## would serve the other's runtime. The one that runs answers on its events
## port, which it wrote to .joy/events-port, so nothing is left to clean up
## when it stops, however it stops.
already_running! : Str, Str, [Some(Str), None] => [Running(Str), NotRunning]
already_running! = |root, host, given| {
	remembered = (Path.utf8(".joy/events-port").read_utf8!() ?? "").trim()
	asked = setting!(given, "JOY_EVENTS_PORT") ?? ""
	address = if (host == "localhost" or host == "0.0.0.0") "127.0.0.1" else host
	for port in [remembered, asked].keep_if(|port| !port.is_empty() and port != "0") {
		request = Request.from_method(GET).with_uri("http://${address}:${port}/.joy/dev").with_timeout(TimeoutMilliseconds(500))
		match Http.send!(request, {}) {
			Ok(response) if Response.status(response) == 200 =>
				match Str.from_utf8_lossy(Response.body(response)).split_first("\n") {
					Ok({ before, after }) if before == root => return Running(after.trim())
					_ => {}
				}
			_ => {}
		}
	}
	NotRunning
}

## Bind `port`, or the next free one, up to `tries` more.
bind_from! : Str, U16, U16, Events, Site => Try(Server, _)
bind_from! = |host, port, tries, events, site| {
	built_roots = site.roots.map(|name| { name, path: Path.utf8(root_dir(name, site.public_dir)), cache: Revalidate })
	mount_roots = site.mounts.map(|mount| { name: mount.root, path: Path.utf8(mount.dir), cache: Revalidate })
	roots = built_roots.concat(mount_roots)
	match Server.start!({ host, port, roots, file_routes: file_routes(site), handlers: front_door_handlers }, |request| route!(events, site, request)) {
		Ok(server) => Ok(server)
		Err(ServerErr(AddrInUse)) if tries > 0 => bind_from!(host, port + 1, tries - 1, events, site)
		Err(err) => Err(err)
	}
}

## What the host answers by itself, so a file never waits behind a slow page.
## The dev builds, public/ and assets/ share the client URL, and what none of
## them has goes on to `route!`. A mount owns its path.
file_routes : Site -> List(Server.FileRoute)
file_routes = |site| {
	built = if (site.roots.is_empty()) [] else [{ path: site.client_url, roots: site.roots, miss: AskHandler, download: False }]
	built.concat(site.mounts.map(|mount| { path: mount.prefix, roots: [mount.root], miss: NotFound, download: mount.download }))
}

## A forwarded request holds its handler until the backend answers or the
## browser gives up on it. So the dev server is never narrower than
## basic-webserver's default of 32 behind it, or slow pages hold up the next
## one.
front_door_handlers : U16
front_door_handlers = 32

root_dir : Str, Str -> Str
root_dir = |name, public_dir|
	match name {
		"client" => ".joy/dev/client"
		"public" => public_dir
		_ => name
	}

route! : Events, Site, Request.Request => Try(Server.Reply, _)
route! = |events, site, request| {
	path =
		match Request.uri(request).split_first("?") {
			Ok({ before, .. }) => before
			Err(_) => Request.uri(request)
		}
	if path == "/.joy/events" {
		return Ok(Server.stream(events, [{ name: "Access-Control-Allow-Origin", value: "*" }]))
	}
	if path == "/.joy/dev" {
		return Ok(Server.respond(Response.from_status(200).with_body(Str.to_utf8("${site.root}\n${site.pages}"))))
	}
	# The host has answered every file by now, see file_routes, all but a
	# folder's index.
	relative = path.drop_prefix(site.client_url)
	if path.starts_with(site.client_url) and (relative.is_empty() or relative.ends_with("/")) {
		file = "${relative}index.html"
		found = site.roots.keep_if_try!(|name| Ok(Path.utf8("${root_dir(name, site.public_dir)}/${file}").is_file!() ?? False))?
		match found.first() {
			Ok(name) => return Ok(Server.file(name, file))
			Err(_) => {}
		}
	}
	match site.proxies.keep_if(|(prefix, _)| under(path, prefix)).sort_with(|(a, _), (b, _)| longer_first(a, b)).first() {
		Ok((_, target)) => forward!(site, target, request)
		Err(_) =>
		# A path without an extension is a page, so an app that changes the
		# URL survives a refresh. A missing file with one is a 404, so a
		# module is never answered with HTML.
			if site.fallback and !has_extension(path) and site.roots.contains("public") {
				Ok(Server.file("public", "index.html"))
			} else {
				Ok(Server.respond(Response.from_status(404)))
			}
	}
}

## Whether `path` is `prefix` or below it.
under : Str, Str -> Bool
under = |path, prefix| prefix == "/" or path == prefix or path.starts_with("${prefix.drop_suffix("/")}/")

longer_first : Str, Str -> [Before, Same, After]
longer_first = |a, b| {
	(la, lb) = (a.count_utf8_bytes(), b.count_utf8_bytes())
	if (la > lb) Before else if (la < lb) After else Same
}

## Headers that belong to one connection, not to the request.
hop_by_hop = ["connection", "keep-alive", "proxy-connection", "transfer-encoding", "upgrade", "te", "trailer", "content-length"]

## Send a request on to a backend with its method, headers and body, and
## answer with what comes back. A local backend sees the browser's Host, as
## behind a reverse proxy, and a remote one its own. The whole answer is read
## before it is passed on, so streamed answers and WebSockets do not go
## through.
forward! : Site, Str, Request.Request => Try(Server.Reply, _)
forward! = |site, target, request| {
	base = target.drop_suffix("/")
	# A stream never ends, so the page that asked would wait for all of it and
	# hear nothing. It is told why instead.
	if Request.headers(request).any(|header| header.name.caseless_ascii_equals("accept") and header.value.contains("text/event-stream")) {
		return Ok(Server.respond(Response.from_status(501).with_body(Str.to_utf8("./joy dev does not pass an event stream through: it reads a backend's whole answer before it passes it on. Open the stream on ${base} itself while you develop.\n"))))
	}
	local = ["http://localhost", "http://127.0.0.1", "http://[::1]"].any(|start| base.starts_with(start))
	# With no server to answer, the waiting page comes at once: Windows takes
	# two seconds to refuse a connection to a port nobody listens on.
	if site.server_url == Some(target) and !(Path.utf8(running_file).is_file!() ?? False) {
		return server_down!(request, "./joy dev could not reach ${base}: the server is not running")
	}
	headers = Request.headers(request).drop_if(|header| hop_by_hop.contains(header.name.with_ascii_lowercased()) or (!local and header.name.caseless_ascii_equals("host")))
	outgoing = request.with_uri("${base}${Request.uri(request)}").with_headers(headers)
	match Http.send!(outgoing, {}) {
		Ok(response) => Ok(Server.respond(response.with_headers(Response.headers(response).drop_if(|header| hop_by_hop.contains(header.name.with_ascii_lowercased())))))
		Err(err) => {
			reason = "./joy dev could not reach ${base}: ${failure_text(err)}"
			if site.server_url == Some(target) {
				server_down!(request, reason)
			} else {
				hint = if (local) " Is it running?" else ""
				Ok(Server.respond(Response.from_status(502).with_body(Str.to_utf8("${reason}.${hint}"))))
			}
		}
	}
}

## Why a request failed, in words. The HTTP client's own message arrives as
## bytes.
failure_text : _ -> Str
failure_text = |err|
	match err {
		HttpErr(Other(bytes)) => Str.from_utf8_lossy(bytes)
		other => Str.inspect(other)
	}

## What the dev server answers for the project's server while that is not up:
## what it is waiting for, and for a page, a document that asks again each
## second, so the page opens by itself once the server answers.
server_down! : Request.Request, Str => Try(Server.Reply, _)
server_down! = |request, reason| {
	status = Path.utf8(status_file).read_utf8!() ?? "The server is not answering"
	wants_page = Request.method_str(request) == "GET" and Request.headers(request).any(|header| header.name.caseless_ascii_equals("accept") and header.value.contains("text/html"))
	response =
		if wants_page {
			Response.from_status(503)
				.with_headers([{ name: "Content-Type", value: "text/html; charset=utf-8" }])
				.with_body(Str.to_utf8(waiting_page(status, reason)))
		} else {
			Response.from_status(503).with_body(Str.to_utf8("${status}\n${reason}\n"))
		}
	Ok(Server.respond(response))
}

waiting_page : Str, Str -> Str
waiting_page = |status, reason| {
	(title, why) = (escape_html(status), escape_html(reason))
	Str.join_with(
		[
			"<!doctype html>",
			"<html>",
			"<head>",
			"<meta charset=\"utf-8\">",
			"<meta name=\"color-scheme\" content=\"light dark\">",
			"<meta http-equiv=\"refresh\" content=\"1\">",
			"<title>${title}</title>",
			"</head>",
			"<body style=\"font-family: system-ui, sans-serif; max-width: 40rem; margin: 4rem auto; padding: 0 1rem\">",
			"<h1 style=\"font-size: 1.25rem\">${title}</h1>",
			"<p>This page opens by itself once the server answers.</p>",
			"<p><small>${why}</small></p>",
			"</body>",
			"</html>",
		],
		"\n",
	)
}

escape_html : Str -> Str
escape_html = |text| text.replace_each("&", "&amp;").replace_each("<", "&lt;")

has_extension : Str -> Bool
has_extension = |path|
	match path.split_last("/") {
		Ok({ after, .. }) => after.contains(".")
		Err(_) => path.contains(".")
	}

## A copy of the platform in .joy/dev/platform that links the host for hot
## reloading, and the roc flags that put it in the platform's place. A release
## ships that host beside its own, and a checkout builds both.
hot_platform! : List(Project.Bundle), Str => Try(List(Str), _)
hot_platform! = |bundles, root| {
	first =
		match bundles {
			[bundle, ..] => bundle
			[] => return Ok([])
		}
	source = Project.platform!(first)
	host = "targets/wasm32/host-hot.wasm"
	if !(Path.utf8("${source}/${host}").is_file!() ?? False) {
		return Build.fail!("There is no ${host} in ${source}. This Joy release is older than ./joy's hot reloading, so run ./joy dev --no-hot.")
	}
	copy = ".joy/dev/platform"
	_ = Path.utf8(copy).delete_all!()
	Path.utf8("${copy}/targets/wasm32").create_all!()?
	for file in Build.list_files!(source)?.keep_if(|file| file.ends_with(".roc")) {
		match file.split_last("/") {
			Ok({ before, .. }) => Path.utf8("${copy}/${before}").create_all!()?
			Err(_) => {}
		}
		text = Path.utf8("${source}/${file}").read_utf8!()?
		Path.utf8("${copy}/${file}").write_utf8!(text.replace_each("# hot: ", ""))?
	}
	Path.utf8("${source}/${host}").copy!(Path.utf8("${copy}/targets/wasm32/host.wasm"))?
	declared =
		match Project.checkout(first) {
			Some(_) => Path.display(Path.utf8("${source}/main.roc").canonicalize!()?)
			None => first.joy
		}
	Ok(["--replace-dep", declared, "${root}/${copy}/main.roc"])
}

## The runtime.js ./joy dev serves, and beside it the module of the project's
## custom effects, when it has any.
write_runtime! : { runtime : Str, custom : Str } => Try({}, _)
write_runtime! = |made| {
	Path.utf8(".joy/dev/client/runtime.js").write_utf8!(made.runtime)?
	if made.custom == "" {
		_ = Path.utf8(".joy/dev/client/effects.js").delete!()
		Ok({})
	} else {
		Path.utf8(".joy/dev/client/effects.js").write_utf8!(made.custom)
	}
}

## The development joy.js and runtime.js, the latter with every feature and
## the hot reloading that listens for the dev server's events, and
## .joy/dev/assets.json, with every name plain and the folders the files live
## in.
write_dev_files! : List(Project.Bundle), U16, Str, Str => Try({}, _)
write_dev_files! = |bundles, dev_port, public_dir, client_url| {
	if dev_port != 0 and !bundles.is_empty() {
		write_runtime!(Build.dev_runtime!(bundles, dev_port)?)?
		Path.utf8(".joy/dev/client/joy.js").write_utf8!(Build.loader!(bundles)?)?
	}
	assets = Build.list_files!("assets")?
	public = Build.list_files!(public_dir)?
	json = JsonText.object([
		("roots", JsonText.object([("joy", JsonText.string("client")), ("assets", JsonText.string("../../assets")), ("public", JsonText.string("../../${public_dir}"))])),
		("joy", JsonText.string("joy.js")),
		("runtime", JsonText.string("runtime.js")),
		("bundles", JsonText.object(bundles.map(|bundle| (bundle.id, JsonText.string("${bundle.id}/app.wasm"))))),
		("assets", JsonText.object(assets.map(|file| (file, JsonText.string(file))))),
		("public", JsonText.array(public.map(JsonText.string))),
	])
	Path.utf8(".joy/dev/assets.json").write_utf8!("${json}\n")?
	# While you work generated/ maps every name to itself.
	if Generated.named!()? {
		match Generated.files(bundles, assets.map(|file| (file, file)), public, client_url) {
			Ok(contents) => {
				changed = Generated.write!("generated", contents)?
				if changed {
					Stdout.line!("Wrote generated/")?
				}
			}
			Err(SameTag(one, other)) => Stderr.line!("The bundles ${one} and ${other} would both be ${Project.tag_of(one)} in generated/Bundle.roc. Rename one of them.")?
			Err(NotATag(bundle)) => Stderr.line!(Generated.not_a_tag(bundle))?
		}
	}
	Ok({})
}

hello : Str, U64 -> Sse.Event
hello = |session, build| Sse.Event.named("hello", ["${session}-${build.to_str()}"])

report : Str, Str -> Sse.Event
report = |name, log| Sse.Event.named("failed", [name, log])

## What a page hears when it connects: where the builds are, and the report of
## each broken one, so a page opened meanwhile shows it too.
greet! : Events, Str, U64, List({ name : Str, log : Str }) => {}
greet! = |events, session, build, failed|
	events.set_greeting!([hello(session, build)].concat(failed.map(|{ name, log }| report(name, log))))

## Where the loop leaves what the project's server is waiting for, for
## server_down!. It is a file because a request's handler shares nothing else
## with the loop.
status_file = ".joy/dev/status"

## There while a server ./joy started runs, whether or not it answers yet.
running_file = ".joy/dev/running"

write_status! : Str => Try({}, _)
write_status! = |status| Path.utf8(status_file).write_utf8!(status)

did_not_build = "The server did not build. roc's report is in the terminal."

## Start a built server, with JOY_ASSETS_JSON pointing it at the dev build
## and `env` besides.
start_server! : Str, Str, List((Str, Str)) => Try(Started, _)
start_server! = |root, name, env| {
	write_status!("The server is starting")?
	Path.utf8(running_file).write_utf8!("")?
	process =
		env
			.fold(Cmd.new(OsStr.from_str("${root}/.joy/dev/servers/${name}/main")), |cmd, (key, value)| cmd.env(OsStr.from_str(key), OsStr.from_str(value)))
			.env(OsStr.from_str("JOY_ASSETS_JSON"), OsStr.from_str("${root}/.joy/dev/assets.json"))
			.stdin(Null)
			.stdout(Pipe)
			.stderr(Pipe)
			.pending_limit(16 * 1024 * 1024)
			.spawn_leashed!()?
	Stdout.line!("Started ${name}")?
	Ok({ name, process, pending: "", ended: False })
}

## Start a --watch command, known in the output by its program's name.
start_watcher! : Str => Try(Started, _)
start_watcher! = |command| {
	name =
		match command.trim().split_first(" ") {
			Ok({ before, .. }) => before
			Err(_) => command.trim()
		}
	process = Build.shell!(command).stdin(Null).stdout(Pipe).stderr(Pipe).pending_limit(16 * 1024 * 1024).spawn_leashed!()?
	Stdout.line!("Started ${command}")?
	Ok({ name, process, pending: "", ended: False })
}

## Stop the old server and start the one just built.
restart_server! : DevState, Str => Try(DevState, _)
restart_server! = |state, name| {
	for child in state.children {
		if child.name == name {
			child.process.close!() ?? {}
		}
	}
	started = start_server!(state.root, name, state.server_env)?
	check =
		match state.check {
			Waiting(port) => Pending({ port, since: Monotonic.now!() })
			other => other
		}
	Ok({ ..state, children: state.children.drop_if(|child| child.name == name).append(started), check })
}

## Ask the server for the loader until it answers, and say that the pages are
## ready. A server that serves its own files and answers 404 hears what to do,
## since its pages then load without their bundles. After 30 seconds without an
## answer ./joy says so, and asks again after the next build.
check_server! : DevState => Try(DevState, _)
check_server! = |state|
	match state.check {
		Pending({ port, since }) => {
			loader = "${state.client_url}joy.js"
			request = Request.from_method(GET).with_uri("http://127.0.0.1:${port.to_str()}${loader}").with_timeout(TimeoutMilliseconds(500))
			match Http.send!(request, {}) {
				Ok(response) => {
					if !state.serve_files and Response.status(response) == 404 {
						Stderr.line!("The server on ${port.to_str()} answers 404 for ${loader}, so its pages load without their bundles. Serve the files with Names.file from generated/, or set JOY_SERVE_FILES=1 if a proxy or a CDN serves them in production, and ./joy dev serves them as it would.")?
					}
					Stdout.line!("Ready on ${state.pages_url}")?
					Ok({ ..state, check: Done })
				}
				Err(_) =>
					if Duration.to_seconds(Monotonic.since(Monotonic.now!(), since)) >= 30 {
						Stderr.line!("The server on ${port.to_str()} has not answered after 30 seconds.")?
						Ok({ ..state, check: Waiting(port) })
					} else {
						Ok(state)
					}
			}
		}
		_ => Ok(state)
	}

## Whether the switch in the environment variable `name` is on: 1, true, yes
## or on, and 0, false, no, off or empty for off.
switch! : Str => Try(Bool, _)
switch! = |name|
	match Env.var_str!(OsStr.from_str(name)) {
		Ok(value) =>
			if ["1", "true", "yes", "on"].contains(value.trim().with_ascii_lowercased()) {
				Ok(True)
			} else if ["", "0", "false", "no", "off"].contains(value.trim().with_ascii_lowercased()) {
				Ok(False)
			} else {
				Build.fail!("${name} is ${Str.inspect(value)}, and ./joy takes 1 or 0.")
			}
		Err(_) => Ok(False)
	}

## A port that is free now, for the project's server.
free_port! : {} => Try(U16, _)
free_port! = |{}| {
	probe = Server.start!({ host: "127.0.0.1", port: 0 }, |_| Ok(Server.respond(Response.from_status(503))))?
	port = probe.port()
	Server.stop!(probe)
	Ok(port)
}

## Print what a child printed since the last look, each line with its name,
## and once, when it ends, `after_exit`.
forward_output! : Started, Str => Try(Started, _)
forward_output! = |child, after_exit| {
	var $pending = child.pending
	var $ended = child.ended
	var $reading = !child.ended
	while $reading {
		match child.process.read!(Duration.zero) {
			Ok(Stdout(bytes)) | Ok(Stderr(bytes)) => {
				lines = "${$pending}${Str.from_utf8_lossy(bytes)}".split_on("\n")
				complete = lines.drop_last(1)
				$pending = lines.last() ?? ""
				for line in complete {
					Stdout.line!("[${child.name}] ${line}")?
				}
			}
			Err(EndOfInput) => {
				if !$pending.is_empty() {
					Stdout.line!("[${child.name}] ${$pending}")?
					$pending = ""
				}
				match child.process.poll!() {
					Ok(Finished(output)) => {
						Stderr.line!("${child.name} exited: ${Str.inspect(output.status)}. ${after_exit}")?
						$ended = True
					}
					_ => {}
				}
				$reading = False
			}
			Err(_) => {
				$reading = False
			}
		}
	}
	Ok({ ..child, pending: $pending, ended: $ended })
}

setting! : [Some(Str), None], Str => Try(Str, [Unset])
setting! = |given, variable|
	match given {
		Some(value) => Ok(value)
		None =>
			match Env.var_str!(OsStr.from_str(variable)) {
				Ok(value) if !value.is_empty() => Ok(value)
				_ => Err(Unset)
			}
	}

parse_port! : Str => Try(U16, _)
parse_port! = |text|
	match U16.from_str(text) {
		Ok(port) => Ok(port)
		Err(_) => Build.fail!("A port is a number up to 65535, not ${text}.")
	}

## `PATH=URL`: requests whose path starts with PATH go to the backend at URL.
parse_proxy! : Str => Try((Str, Str), _)
parse_proxy! = |given|
	match given.split_first("=") {
		Ok({ before, after }) if before.starts_with("/") and (after.starts_with("http://") or after.starts_with("https://")) => Ok((before, after))
		_ => Build.fail!("--proxy takes PATH=URL, like /api=http://localhost:3000, not ${given}.")
	}

## `PATH=DIR`: requests whose path starts with PATH get the files of DIR.
parse_mount! : Str, Str => Try((Str, Str), _)
parse_mount! = |flag, given|
	match given.split_first("=") {
		Ok({ before, after }) if before.starts_with("/") and !after.is_empty() => Ok((before, after))
		_ => Build.fail!("${flag} takes PATH=DIR, like /videos=uploads/videos, not ${given}.")
	}

## Give every mount its root's name and make sure its folder exists: a folder
## of uploads may have nothing in it yet, and a root has to exist to be served.
start_mounts! : List({ prefix : Str, dir : Str, download : Bool }), List({ prefix : Str, dir : Str, download : Bool }) => Try(List(Mount), _)
start_mounts! = |plain, downloads| {
	var $mounts = []
	for mount in plain.concat(downloads) {
		Path.utf8(mount.dir).create_all!()?
		$mounts = $mounts.append({ prefix: mount.prefix, dir: mount.dir, root: "mount-${$mounts.len().to_str()}", download: mount.download })
	}
	Ok($mounts)
}

## The words of a space separated setting, none when it is not set.
setting_words! : Str => List(Str)
setting_words! = |name| (Env.var_str!(OsStr.from_str(name)) ?? "").split_on(" ").drop_if(|part| part.is_empty())
