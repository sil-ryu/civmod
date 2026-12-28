-- ===========================================================================
--	Project SHOGUN - minimal JSON encode/decode
--	Civ VI's Lua sandbox ships no JSON library. Persistent army state and the
--	battle contract with the external battle program both use JSON, so the
--	same encoding is used for unit properties and for the bridge.
-- ===========================================================================

ShogunJson = {};

local ARRAY_MARKER = {};

-- Marks a table so it always encodes as a JSON array, even when empty.
function ShogunJson.Array(t)
	t = t or {};
	t[ARRAY_MARKER] = true;
	return t;
end

local function IsArray(t)
	if t[ARRAY_MARKER] then
		return true;
	end
	local n = 0;
	for k, _ in pairs(t) do
		if type(k) ~= "number" then
			return false;
		end
		n = n + 1;
	end
	return n > 0 and n == #t;
end

local ESCAPES = { ['"'] = '\\"', ['\\'] = '\\\\', ['\b'] = '\\b', ['\f'] = '\\f', ['\n'] = '\\n', ['\r'] = '\\r', ['\t'] = '\\t' };

local function EncodeString(s)
	return '"' .. string.gsub(s, '[%c"\\]', function(c)
		return ESCAPES[c] or string.format("\\u%04x", string.byte(c));
	end) .. '"';
end

local Encode;
Encode = function(v, out)
	local t = type(v);
	if v == nil then
		out[#out + 1] = "null";
	elseif t == "boolean" then
		out[#out + 1] = v and "true" or "false";
	elseif t == "number" then
		if v ~= v or v == math.huge or v == -math.huge then
			out[#out + 1] = "null";
		elseif v == math.floor(v) and math.abs(v) < 2^53 then
			-- Not "%d": Lua 5.1 on Windows formats it through a 32-bit long.
			out[#out + 1] = string.format("%.0f", v);
		else
			out[#out + 1] = string.format("%.6g", v);
		end
	elseif t == "string" then
		out[#out + 1] = EncodeString(v);
	elseif t == "table" then
		if IsArray(v) then
			out[#out + 1] = "[";
			for i = 1, #v do
				if i > 1 then out[#out + 1] = ","; end
				Encode(v[i], out);
			end
			out[#out + 1] = "]";
		else
			out[#out + 1] = "{";
			local first = true;
			for k, item in pairs(v) do
				if type(k) == "string" then
					if not first then out[#out + 1] = ","; end
					first = false;
					out[#out + 1] = EncodeString(k);
					out[#out + 1] = ":";
					Encode(item, out);
				end
			end
			out[#out + 1] = "}";
		end
	else
		error("ShogunJson: cannot encode " .. t);
	end
end

function ShogunJson.Encode(v)
	local out = {};
	Encode(v, out);
	return table.concat(out);
end

-- ===========================================================================
local function SkipWs(s, i)
	local _, e = string.find(s, "^[ \n\r\t]*", i);
	return e + 1;
end

local Decode;

local function DecodeString(s, i)
	-- s[i] is the opening quote
	local parts = {};
	local j = i + 1;
	while true do
		local c = string.sub(s, j, j);
		if c == "" then
			error("ShogunJson: unterminated string");
		elseif c == '"' then
			return table.concat(parts), j + 1;
		elseif c == "\\" then
			local n = string.sub(s, j + 1, j + 1);
			if n == "u" then
				local code = tonumber(string.sub(s, j + 2, j + 5), 16) or 63;
				parts[#parts + 1] = code < 128 and string.char(code) or "?";
				j = j + 6;
			else
				local map = { b = "\b", f = "\f", n = "\n", r = "\r", t = "\t" };
				parts[#parts + 1] = map[n] or n;
				j = j + 2;
			end
		else
			local e = string.find(s, '["\\]', j) or (#s + 1);
			parts[#parts + 1] = string.sub(s, j, e - 1);
			j = e;
		end
	end
end

Decode = function(s, i)
	i = SkipWs(s, i);
	local c = string.sub(s, i, i);
	if c == "{" then
		local obj = {};
		i = SkipWs(s, i + 1);
		if string.sub(s, i, i) == "}" then
			return obj, i + 1;
		end
		while true do
			i = SkipWs(s, i);
			if string.sub(s, i, i) ~= '"' then
				error("ShogunJson: expected key at " .. i);
			end
			local key;
			key, i = DecodeString(s, i);
			i = SkipWs(s, i);
			if string.sub(s, i, i) ~= ":" then
				error("ShogunJson: expected ':' at " .. i);
			end
			obj[key], i = Decode(s, i + 1);
			i = SkipWs(s, i);
			c = string.sub(s, i, i);
			if c == "}" then
				return obj, i + 1;
			elseif c ~= "," then
				error("ShogunJson: expected ',' or '}' at " .. i);
			end
			i = i + 1;
		end
	elseif c == "[" then
		local arr = ShogunJson.Array({});
		i = SkipWs(s, i + 1);
		if string.sub(s, i, i) == "]" then
			return arr, i + 1;
		end
		while true do
			arr[#arr + 1], i = Decode(s, i);
			i = SkipWs(s, i);
			c = string.sub(s, i, i);
			if c == "]" then
				return arr, i + 1;
			elseif c ~= "," then
				error("ShogunJson: expected ',' or ']' at " .. i);
			end
			i = i + 1;
		end
	elseif c == '"' then
		return DecodeString(s, i);
	elseif string.sub(s, i, i + 3) == "true" then
		return true, i + 4;
	elseif string.sub(s, i, i + 4) == "false" then
		return false, i + 5;
	elseif string.sub(s, i, i + 3) == "null" then
		return nil, i + 4;
	else
		local _, e = string.find(s, "^-?[%d%.eE+-]+", i);
		if e == nil then
			error("ShogunJson: unexpected '" .. c .. "' at " .. i);
		end
		return tonumber(string.sub(s, i, e)), e + 1;
	end
end

function ShogunJson.Decode(s)
	local v, _ = Decode(s, 1);
	return v;
end
