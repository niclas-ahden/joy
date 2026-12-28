import url.Uri

## All the URLs of the app, as one type.
##
## `parse` turns a URL into a `Route`.
## `to_path` turns a `Route` back into a URL. Use it for your links, so that
##           URLs are only ever written in this file.
Route := [Home, Quote, About].{

	## Lets you compare routes with `==`.
	is_eq : _

	parse : Str -> Try(Route, [NotFound])
	parse = |url|
		match Uri.parse(url).path().split_on("/").drop_if(|segment| segment.is_empty()) {
			[] => Ok(Home)
			["quote"] => Ok(Quote)
			["about"] => Ok(About)
			_ => Err(NotFound)
		}

	to_path : Route -> Str
	to_path = |route|
		match route {
			Home => "/"
			Quote => "/quote"
			About => "/about"
		}

	label : Route -> Str
	label = |route|
		match route {
			Home => "Home"
			Quote => "Quote"
			About => "About"
		}

	menu : List(Route)
	menu = [Home, Quote, About]
}
