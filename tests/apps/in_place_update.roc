# A model holding a 10,000-element list (80 KB) that mutates one slot per
# click. When the host transfers MODEL into `update` with refcount 1, Roc's
# opportunistic in-place mutation reuses the existing list buffer without
# allocating a second 80 KB copy.
app [Model, Msg, init, subscriptions, update, view] {
	html: "https://github.com/niclas-ahden/joy-html/releases/download/0.18.0/6XAQypURmG12GNMHHZmjcXVGtctYy52mmPZoaUMWejRK.tar.zst",
	pf: platform "../../platform/main.roc",
}

import html.Attribute exposing [id, on_click]
import html.Html exposing [button, div, p, text]
import pf.Effect
import pf.Sub

Model : { items : List(I64) }

Msg : [Mutate]

init : Str -> (Model, List(Effect(Msg)))
init = |_| ({ items: List.repeat(0, 10_000) }, [])

update : Model, Msg -> (Model, List(Effect(Msg)))
update = |model, msg|
	match msg {
		Mutate => {
			{ items } = model
			head = items.get(0) ?? 0
			next = items.set(0, head + 1) ?? []
			({ items: next }, [])
		}
	}

view : Model -> Html(Msg)
view = |model| {
	head = model.items.get(0) ?? 0
	div(
		[],
		[
			button([id("mutate"), on_click(Mutate)], [text("Mutate")]),
			p([id("summary")], [text("head=${head.to_str()} len=${model.items.len().to_str()}")]),
		],
	)
}

subscriptions : Model -> List(Sub(Msg))
subscriptions = |_| []
