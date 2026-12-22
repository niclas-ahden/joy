import pf.Cmd
import pf.Duration
import pf.Env
import pf.Monotonic
import pf.OsStr
import pf.Path
import pf.Sleep
import pf.Stderr
import pf.Tcp
import Browser

## Shared plumbing for the browser tests of hot reloading, which run ./joy dev on
## a copy of a project (tests/e2e/hot_project or hot_pages) in build/<opt>/, with
## the CLI e2e.roc builds beside it. A build takes as long as it takes and a page
## that reloads has no answer meanwhile, so these wait by asking again, where
## assert! could time out.
HotDev :: [].{

	## Whether the CLI is built: it is not on Windows, which has no host for it
	## yet, and a test then passes without running.
	has_cli! = || {
		opt = Env.var_str!("JOY_OPT") ?? "speed"
		Path.utf8("build/${opt}/joy-cli").is_file!() ?? False
	}

	## Run ./joy dev with `args` on a fresh copy of `fixture`, named `name`, and open
	## a browser.
	start! = |name, fixture, args| {
		opt = Env.var_str!("JOY_OPT") ?? "speed"
		dir = "build/${opt}/${name}"
		_ = shell("rm -rf ${dir} && cp -r tests/e2e/${fixture} ${dir}").run!()?
		HotDev.run!(dir, args)
	}

	## An empty folder at `dir`, for a test to write its own project in.
	fresh! = |dir| {
		_ = shell("rm -rf ${dir} && mkdir -p ${dir}").run!()?
		Ok({})
	}

	## Start a project from `template` at `dir`, a folder of build/<opt>/, on this
	## checkout's platform, as ./joy init does for someone new.
	init! = |dir, template| {
		_ = shell("rm -rf ${dir} && mkdir -p ${dir} && cd ${dir} && ../joy-cli init --template ${template} --joy-checkout ../../.. --no-input").stdout(Null).stderr(Null).run!()?
		if Path.utf8("${dir}/client").is_dir!() ?? False {
			Ok({})
		} else {
			Err(InitWroteNoProject(dir))
		}
	}

	## Run ./joy dev with `args` on the project at `dir`, a folder of build/<opt>/, and
	## open a browser. The port is one the operating system picks, so another run
	## on this machine, such as a second CI runner, never answers in its place.
	run! = |dir, args| {
		probe = Tcp.listen!("127.0.0.1", 0, Duration.seconds(5))?
		port = probe.local_port!()?.to_str()
		probe.close!()?
		dev = shell("cd ${dir} && exec ../joy-cli dev --port ${port} ${args} > ${dev_log(dir)} 2>&1").spawn_leashed!()?
		watchdog = watchdog!()?
		{ browser, page } = Browser.launch!()?
		Ok({ dir, dev, watchdog, browser, page, url: "http://localhost:${port}" })
	}

	## Run ./joy dev on the project at `dir` and open a browser, for a project whose
	## own server serves its pages: the server listens on `port`, and `env` is the
	## rest of its environment, as `NAME=value` words.
	serve! = |dir, port, env| {
		dev = shell("cd ${dir} && PORT=${port} ${env} exec ../joy-cli dev > ${dev_log(dir)} 2>&1").spawn_leashed!()?
		watchdog = watchdog!()?
		{ browser, page } = Browser.launch!()?
		Ok({ dir, dev, watchdog, browser, page, url: "http://127.0.0.1:${port}" })
	}

	## Close the browser and ./joy dev.
	stop! = |started| {
		note!("stop")?
		started.watchdog.close!() ?? {}
		started.browser.close!()?
		started.dev.close!() ?? {}
		Ok({})
	}

	## Replace `from` in a file, which ./joy dev then notices.
	edit! = |file, from, to| {
		note!("edit ${file}: ${from} -> ${to}")?
		text = Path.utf8(file).read_utf8!()?
		if !text.contains(from) {
			return Err(NothingToEdit({ file, from }))
		}
		Path.utf8(file).write_utf8!(text.replace_first(from, to))
	}

	## Go to `url` once `ready` is on the page there. The first builds take a while.
	open! = |page, url, ready| {
		note!("open ${url} until ${ready} is there")?
		start = Monotonic.now!()
		var $left = patience
		while $left > 0 {
			match page.navigate!(url) {
				Ok(_) => {
					# An app mounts a moment after its page has loaded. Going to
					# the page again starts that over, so look a few times first.
					var $looks = 15
					while $looks > 0 and $left > 0 {
						if answers!(page, "String(document.querySelector('${ready}') !== null)", "true") {
							return done!(start)
						}
						Sleep.millis!(200)?
						$looks = $looks - 1
						$left = $left - 1
					}
				}

				Err(_) => {
					Sleep.millis!(200)?
					$left = $left - 1
				}
			}
		}
		Err(NeverOpened(url))
	}

	## Wait for an element to hold `text`, on a page with its apps mounted.
	shows! = |page, selector, text| {
		note!("wait for ${selector} to say ${text}")?
		start = Monotonic.now!()
		var $left = patience
		while $left > 0 {
			if answers!(page, "String(document.querySelector('${selector}')?.textContent)", text) {
				return done!(start)
			}
			Sleep.millis!(200)?
			$left = $left - 1
		}
		Err(NeverShown({ selector, text }))
	}

	## Wait for roc's report over the page to say `text`.
	reports! = |page, text| {
		note!("wait for the report to say ${text}")?
		start = Monotonic.now!()
		var $left = patience
		while $left > 0 {
			if answers!(page, "String(document.querySelector('joy-build-report')?.shadowRoot.querySelector('pre').textContent.includes('${text}'))", "true") {
				return done!(start)
			}
			Sleep.millis!(200)?
			$left = $left - 1
		}
		Err(NoReport(text))
	}

	## Wait until the report is gone.
	no_report! = |page| {
		note!("wait for the report to go")?
		start = Monotonic.now!()
		var $left = patience
		while $left > 0 {
			if answers!(page, "String(document.querySelector('joy-build-report') === null)", "true") {
				return done!(start)
			}
			Sleep.millis!(200)?
			$left = $left - 1
		}
		Err(ReportStayed)
	}

	## Wait for the page to take a stylesheet's new color.
	styled! = |page, color| {
		note!("wait for the color ${color}")?
		start = Monotonic.now!()
		var $left = patience
		while $left > 0 {
			if answers!(page, "getComputedStyle(document.body).color", color) {
				return done!(start)
			}
			Sleep.millis!(200)?
			$left = $left - 1
		}
		Err(NeverStyled(color))
	}

	## Mark the document, so a test can tell later whether it is still the same one.
	mark! = |page| {
		_ = page.evaluate!("(window.samePage = 'yes', 'marked')")?
		Ok({})
	}

	## Fails unless the document is the one `mark!` marked.
	same_page! = |page| same!(page.evaluate!("String(window.samePage)")?, "yes")

	## Wait for a page load, which clears the mark.
	reloaded! = |page| {
		note!("wait for the page to reload")?
		start = Monotonic.now!()
		var $left = patience
		while $left > 0 {
			if answers!(page, "String(window.samePage)", "undefined") {
				return done!(start)
			}
			Sleep.millis!(200)?
			$left = $left - 1
		}
		Err(NeverReloaded)
	}

	## Fails unless `got` is `want`.
	same! = |got, want| if (got == want) Ok({}) else Err(NotSame({ got, want }))

	## Let builds and events settle, for a test that shows nothing happened.
	quiet! = || Sleep.millis!(3_000)
}

## Tries at 200 ms each.
patience = 300

## Run a command line, which sets the working directory for ./joy dev.
shell = |line| Cmd.new(OsStr.from_str("bash")).args(["-c", line].map(OsStr.from_str))

## Where ./joy dev's output goes, from inside the project at `dir`: beside the
## project, so the watch does not see it, and named after the engine, which
## bash fills in, so CI can print it after a test fails.
dev_log : Str -> Str
dev_log = |dir|
	match dir.split_last("/") {
		Ok({ after, .. }) => "../${after}.$JOY_BROWSER.dev.log"
		Err(_) => "../${dir}.$JOY_BROWSER.dev.log"
	}

## Whether the page, with its apps mounted, gives `want` for an expression. A page
## that is reloading gives nothing.
answers! = |page, expression, want| {
	mounted =
		match page.evaluate!("String(document.querySelector('[data-joy-mounted], body[data-ready]') !== null)") {
			Ok(answer) => answer == "true"
			Err(_) => False
		}
	match page.evaluate!(expression) {
		Ok(answer) => mounted and answer == want
		Err(_) => False
	}
}

## Print a step of the test, which e2e.roc shows beside the test's result. A test
## that hangs then shows the step it hung in.
note! = |text| Stderr.line!("  ${text}")

## Note how long a wait took.
done! = |start| {
	note!("  took ${start.elapsed!().to_str()}")?
	Ok({})
}

## A process that prints the busiest processes on Linux after 105 seconds, shortly
## before e2e.roc gives up on a test at 120. A page stuck in a loop shows as a
## browser process at full CPU, one that waits for something as an idle one.
watchdog! = || shell(
	\\[ "$(uname)" = Linux ] || exec sleep 1000
	\\sleep 105 > /dev/null 2>&1
	\\echo "  still running after 105 s, the busiest processes:" >&2
	\\top -b -c -w 220 -n 2 -d 1 | awk '/^top -/ { n++ } n == 2' | head -20 >&2
	\\exec sleep 1000
).spawn_leashed!()
