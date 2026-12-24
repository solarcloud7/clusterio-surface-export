local Json = require("modules/surface_export/utils/json-compat")
-- Reads the experimental format of earlier versions. A save can still hold such an export.
local SectionCodec = { VERSION = 1, MAX_FRAME_BYTES = 65536, MAX_FRAMES = 4096 }

function SectionCodec.new_decoder(count)
  assert(type(count)=="number" and count%1==0 and count>=1 and count<=SectionCodec.MAX_FRAMES, "invalid section count")
  return {count=count,next=1,data={},fields={},array_fields={}}
end

function SectionCodec.decode_step(state, text)
  assert(type(text)=="string" and #text<=SectionCodec.MAX_FRAME_BYTES,"invalid section size")
  local frame = assert(Json.json_to_table_compat(text), "invalid section JSON")
  assert(type(frame)=="table", "section must be an object")
  assert(frame.version==1 and frame.seq==state.next and state.next<=state.count,"invalid section sequence")
  assert(type(frame.key)=="string" and #frame.key<=256,"invalid section key")
  local key = frame.key
  if frame.first ~= nil then
    assert(frame.value == nil, "ambiguous section value")
    assert(key=="entities" or key=="tiles" or key=="belt_side_groups","invalid sectional array")
    assert(not state.fields[key] or state.array_fields[key],"duplicate section field")
    assert(type(frame.values)=="table" and #frame.values>0,"empty section array")
    local array = state.data[key] or {}
    assert(frame.first==#array+1,"invalid section range")
    for index in pairs(frame.values) do
      assert(type(index)=="number" and index%1==0 and index>=1 and index<=#frame.values, "invalid array entry")
    end
    for i=1,#frame.values do
      assert(type(frame.values[i])=="table", "invalid array record")
      array[#array+1]=frame.values[i]
    end
    state.data[key]=array
    state.array_fields[key]=true
  else
    assert(frame.value ~= nil and frame.values == nil, "missing or ambiguous section value")
    assert(not state.fields[key],"duplicate section field")
    state.data[key]=frame.value
  end
  state.fields[key]=true
  state.next=state.next+1
  return state.next>state.count and state.data or nil
end

return SectionCodec
