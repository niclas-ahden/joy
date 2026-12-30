## Just enough JSON to write assets.json and `./joy bundles --json`.
JsonText :: [].{
	string : Str -> Str
	string = |text| {
		bytes = Str.to_utf8(text)
		var $out = List.with_capacity(bytes.len() + 2)
		$out = $out.append('"')
		for byte in bytes {
			if byte == '"' {
				$out = $out.append('\\').append('"')
			} else if byte == '\\' {
				$out = $out.append('\\').append('\\')
			} else if byte == '\n' {
				$out = $out.append('\\').append('n')
			} else if byte == '\r' {
				$out = $out.append('\\').append('r')
			} else if byte == '\t' {
				$out = $out.append('\\').append('t')
			} else if byte < 0x20 {
				$out =
					$out
						.append('\\')
						.append('u')
						.append('0')
						.append('0')
						.append(hex_digit(byte // 16))
						.append(hex_digit(byte % 16))
			} else {
				$out = $out.append(byte)
			}
		}
		$out = $out.append('"')
		Str.from_utf8($out) ?? text
	}

	object : List((Str, Str)) -> Str
	object = |fields|
		if fields.is_empty() {
			"{}"
		} else {
			"{ ${Str.join_with(fields.map(|(key, value)| "${string(key)}: ${value}"), ", ")} }"
		}

	array : List(Str) -> Str
	array = |items| "[${Str.join_with(items, ", ")}]"
}

hex_digit : U8 -> U8
hex_digit = |n| if n < 10 { '0' + n } else { 'a' + n - 10 }
