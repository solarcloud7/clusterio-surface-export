-- Cargo-integrity regressions: production Lua with deterministic fake engine objects.
-- No live game, restoration APIs, event transport, or source deletion is exercised.
local root='docker/seed-data/external_plugins/surface_export/module/'
local cache, logs = {}, {}
local function noop() end
local function count(t)local n=0 for _ in pairs(t or {})do n=n+1 end return n end
local function sum(t)local n=0 for _,v in pairs(t or {})do n=n+v end return n end
local env=setmetatable({storage={surface_export_config={},async_job_results={}},game={tick=100,print=noop},log=function(v)logs[#logs+1]=v end,table_size=count},{__index=_G})
local function loadmod(name)
 if cache[name]then return cache[name]end
 local fn=assert(loadfile(root..name..'.lua','t',env)); local m=fn();cache[name]=m;return m
end
env.require=function(path)
 local name=path:match('^modules/surface_export/(.*)$')
 if not name then return {} end
 return loadmod(name)
end
cache['utils/version-compat']={}
local gu=loadmod('utils/game-utils')
local util={QUALITY_NORMAL='normal',HIGH_TEMP_THRESHOLD=10000,make_quality_key=gu.make_quality_key,make_fluid_temp_key=gu.make_fluid_temp_key,parse_fluid_temp_key=gu.parse_fluid_temp_key,sum_items=sum,sum_fluids=sum}
cache['utils/util']=util
cache['export_scanners/fluid-registry']={}
cache['utils/operation-timing']={start=noop,stop=noop,fail=noop,finish=noop}
local scanner=loadmod('export_scanners/inventory-scanner')
local counter=loadmod('validators/cargo-counter')
local verification=loadmod('validators/verification')
local accumulator=loadmod('export_scanners/source-cargo-integrity')
do
 local flags=loadmod('validators/entity-flags')
 local compat=dofile(root..'utils/version-compat.lua')
 local function settings(controlled, name)
  return {playback_volume=0.375,playback_mode='local',allow_polyphony=false,
   volume_controlled_by_signal=controlled,volume_signal_id=name and {type='virtual',name=name}}
 end
 local speaker={valid=true,get_logistic_point=noop,type='programmable-speaker',name='programmable-speaker'}
 local data={}
 local record={entity_id=43,type=speaker.type,name=speaker.name,specific_data=data}
 local readings={}
 local function capture(controlled, name)
  readings={}
  speaker.parameters=settings(controlled,name)
  data.speaker_parameters=settings(controlled,name)
  assert(not flags.capture_source(speaker,record,readings))
  assert(readings.entity_43 and readings.entity_43.speaker,'untagged speaker must be independently measured')
 end
 local function check(field,expectedUnknown)
  local detail,unknown=flags.check_destination({record},{[43]=speaker},readings)
  if not field then assert(not detail,detail);return end
  assert(detail and detail:find(field,1,true) and unknown==expectedUnknown,tostring(detail))
 end
 capture(false,nil)
 check()
 speaker.parameters.volume_signal_id={name='iron-plate'}
 check('volume_signal_id',false)
 capture(false,'signal-C')
 check()
 capture(true,'signal-C')
 check()
 for _,field in ipairs({'volume_signal_id','volume_controlled_by_signal','playback_mode','playback_volume','allow_polyphony'}) do
  speaker.parameters=settings(true,'signal-C')
  speaker.parameters[field]=({volume_controlled_by_signal=false,playback_mode='global',playback_volume=0,allow_polyphony=true})[field]
  check(field,false)
 end
 for k,v in pairs({name='signal-F',type='item',quality='rare'}) do
  speaker.parameters=settings(true,'signal-C')
  speaker.parameters.volume_signal_id[k]=v
  check('volume_signal_id',false)
 end
 speaker.parameters=settings(true,'signal-C')
 data.speaker_parameters.volume_signal_id.name='signal-F'
 speaker.parameters.volume_signal_id.name='signal-F'
 check('volume_signal_id',false) -- payload and live agree with each other only
 data.speaker_parameters=nil
 local detail,unknown=flags.capture_source(speaker,record,{})
 assert(detail and unknown)
 check('payload',true)
 capture(true,'signal-C')
 speaker.parameters.volume_controlled_by_signal=nil
 check('volume_controlled_by_signal',true)
 speaker.parameters=nil
 setmetatable(speaker,{__index=function(_,key) if key=='parameters' then error('unreadable') end end})
 check('unreadable',true)
 detail,unknown=flags.capture_source(speaker,record,{})
 assert(detail and unknown)
 capture(true,'signal-C')
 local payload={schema_version=compat.transfer_schema(readings),verification={entity_flags=readings},
  platform={construction_requests={}},entities={record}}
 assert(payload.schema_version=='2.7.0' and compat.check_payload_schema(payload,true))
 payload.schema_version=compat.transfer_schema({})
 assert(payload.schema_version=='2.6.0' and not compat.check_payload_schema(payload,true))
 payload.entities={}
 payload.verification.entity_flags={}
 assert(compat.check_payload_schema(payload,true))
 readings.entity_43.speaker.volume_signal_id=nil
 check('volume_signal_id',true)
 readings={}
 check('source',true)
end
do
 local inserter={valid=true,get_logistic_point=noop,name='burner-inserter',type='inserter',unit_number=7,fluids_count=0,
  use_filters=false,filter_slot_count=0,
  position={x=1.5,y=0.5},held_stack={valid=true,valid_for_read=false},
  get_max_inventory_index=function()return 0 end,pickup_from_left_lane=false,pickup_from_right_lane=true}
 local function census(value)
  local state=accumulator.new({segments={}})
  accumulator.record(state,inserter,{entity_id=7,name=inserter.name,type=inserter.type,
   specific_data={pickup_from_left_lane=value,pickup_from_right_lane=true,use_filters=false}})
  return accumulator.verdict(state),state.entity_flags
 end
 local verified,readings=census(false)
 assert(verified.ok and readings.entity_7.pickup_from_left_lane==false)
 local flags=loadmod('validators/entity-flags')
 local record={entity_id=7,name=inserter.name,type='inserter',specific_data={pickup_from_left_lane=false,pickup_from_right_lane=true,use_filters=false}}
 assert(not flags.check_destination({record},{[7]=inserter},readings))
 inserter.pickup_from_right_lane=false
 assert(flags.check_destination({record},{[7]=inserter},readings):find("pickup_from_right_lane"))
 inserter.pickup_from_right_lane=true
 assert(flags.check_destination({},{},readings), 'missing destination record passed')
 assert(flags.check_destination({record,record},{[7]=inserter},readings), 'duplicate destination passed')
 local compat=dofile(root..'utils/version-compat.lua')
 assert(not compat.check_payload_schema({schema_version='2.2.0',verification={}}))
 assert(compat.check_payload_schema({schema_version='2.2.0',verification={entity_flags=readings}}))
 assert(compat.check_payload_schema({schema_version='2.3.0',verification={entity_flags={}}}))
 assert(not compat.check_payload_schema({schema_version='2.3.0',verification={}}))
 assert(not compat.check_payload_schema({schema_version='2.2.0',verification={entity_flags={}}}))
 local omitted=census(nil)
 assert(not omitted.ok and not omitted.measurementAvailable and omitted.flagError:find('pickup_from_left_lane'))
 local flipped=census(true)
 assert(not flipped.ok and flipped.measurementAvailable and flipped.flagError:find('differs'))
 inserter.pickup_from_left_lane=nil
 setmetatable(inserter,{__index=function(_,key)if key=='pickup_from_left_lane'then error('injected read error')end end})
 local unreadable=census(false)
 assert(not unreadable.ok and not unreadable.measurementAvailable and unreadable.flagError:find('injected read error'))
 print('PASS source refuses omitted, flipped or unreadable inserter state even with no cargo')
end
do
 local flags=loadmod('validators/entity-flags')
 local compat=dofile(root..'utils/version-compat.lua')
 local stack={valid=true,valid_for_read=true,name="firearm-magazine",count=1,quality={name="rare"},
  prototype={type="ammo"},is_ammo=true,is_tool=false,ammo=7,health=1,spoil_percent=0}
 local arm={valid=true,get_logistic_point=noop,type="inserter",name="inserter",position={x=1.5,y=2.5},held_stack=stack,
  use_filters=false,filter_slot_count=0,
  pickup_from_left_lane=true,pickup_from_right_lane=false}
 local data={pickup_from_left_lane=true,pickup_from_right_lane=false,use_filters=false,held_item=scanner.extract_inserter_held_item(arm)}
 local record={entity_id=9,type="inserter",name="inserter",specific_data=data}
 local readings={}
 assert(not flags.capture_source(arm,record,readings))
 local function check(field,unknown)
  local reason,missing=flags.check_destination({record},{[9]=arm},readings)
  if not field then assert(not reason,reason);return end
  assert(reason and reason:find(field,1,true) and missing==unknown,tostring(reason))
 end
 check()
 local payload={schema_version=compat.transfer_schema(readings),verification={entity_flags=readings},
  platform={construction_requests={}},entities={record}}
 assert(payload.schema_version=="2.9.0" and compat.check_payload_schema(payload,true))
 assert(compat.transfer_schema({{speaker={}},{hand={occupied=false}}})=="2.9.0")
 payload.schema_version="2.8.0"
 assert(not compat.check_payload_schema(payload,true) and compat.check_payload_schema(payload,false))
 payload.schema_version="2.7.0"
 assert(not compat.check_payload_schema(payload,true) and compat.check_payload_schema(payload,false))
 stack.ammo=10
 check("live.ammo",false)
 data.held_item.ammo=10
 check("payload.ammo",false) -- a matching payload and destination still disagree with the original
 data.held_item.ammo=nil
 check("payload.ammo",true)
 local detail,unknown=flags.capture_source(arm,record,{})
 assert(detail and unknown)
 data.held_item.ammo=7
 stack.ammo=nil
 setmetatable(stack,{__index=function(_,k) if k=="ammo" then error("unavailable ammunition") end end})
 check("unavailable ammunition",true)
 detail,unknown=flags.capture_source(arm,record,{})
 assert(detail and unknown)
 stack.ammo=7
 for _,field in ipairs({"health","spoil_percent","quality","valid_for_read"}) do
  local saved=stack[field];stack[field]=nil;check("unreadable",true);stack[field]=saved
 end
 stack.valid_for_read=false
 check("occupancy",false)
 stack.valid_for_read=true
 arm.position={x=2.5,y=2.5}
 check("owner",false)
 arm.position={x=1.5,y=2.5}
 readings.entity_9.hand=nil
 check("source hand",true)
 print("PASS independent held stack, metadata, owner, unknown reads and transfer schema")
end
do
 local flags=loadmod('validators/entity-flags')
 local slots={{name="iron-plate"},nil,{name="iron-plate",quality="rare",comparator="≥"}}
 local arm={valid=true,get_logistic_point=noop,type="inserter",name="inserter",position={x=1,y=2},held_stack={valid=true,valid_for_read=false},
  pickup_from_left_lane=true,pickup_from_right_lane=true,filter_slot_count=3,use_filters=true,
  inserter_filter_mode="blacklist",get_filter=function(i) return slots[i] end}
 local record={entity_id=9,type="inserter",name="inserter",specific_data={pickup_from_left_lane=true,
  pickup_from_right_lane=true,use_filters=true,filter_mode="blacklist"},
  entity_filters={{index=3,name="iron-plate",quality="rare",comparator="≥"},{index=1,name="iron-plate"}}}
 local readings={}
 assert(not flags.capture_source(arm,record,readings))
 local function check(field,unknown)
  local reason,missing=flags.check_destination({record},{[9]=arm},readings)
  if not field then assert(not reason,reason);return end
  assert(reason and reason:find(field,1,true) and missing==unknown,tostring(reason))
 end
 check()
 local original=readings.entity_9.filters
 assert(original.slots[1].quality==false and original.slots[2]==false)
 slots[1].quality="normal"
 check("slot 1 live quality",false)
 record.entity_filters[2].quality="normal"
 check("slot 1 payload quality",false) -- a matching payload and arrival still differ from the witness
 slots[1].quality=nil
 assert(flags.capture_source(arm,record,{}):find("payload quality"))
 record.entity_filters[2].quality=nil
 slots[2]=slots[1];check("slot 2 live occupancy",false);slots[2]=nil
 slots[3].comparator="=";check("live comparator",false);slots[3].comparator="≥"
 slots[3].name="copper-plate";check("live name",false);slots[3].name="iron-plate"
 arm.use_filters=false;check("use_filters",false);arm.use_filters=true
 arm.inserter_filter_mode="whitelist";check("filter_mode",false);arm.inserter_filter_mode="blacklist"
 record.specific_data.filter_mode=nil;check("filter_mode",true);record.specific_data.filter_mode="blacklist"
 arm.filter_slot_count=2;check("filter_slot_count",false);arm.filter_slot_count=3
 record.entity_filters[1].index=1;check("duplicate",true);record.entity_filters[1].index=3
 original.slots[2]=nil;check("missing source reading",true);original.slots[2]=false
 original.slots[1].quality=nil;check("missing source reading",true);original.slots[1].quality=false
 readings.entity_9.filters=nil;check("missing source filter",true);readings.entity_9.filters=original
 record.filter_read_error="failed initial read"
 local reason,unknown=flags.capture_source(arm,record,{})
 assert(unknown and reason:find("failed initial read"))
 record.filter_read_error=nil
 arm.get_filter=function(i) if i==2 then error("failed empty slot") end return slots[i] end
 check("failed empty slot",true)
 reason,unknown=flags.capture_source(arm,record,{})
 assert(unknown and reason:find("failed empty slot"))
 print("PASS independent inserter filters, occupied and empty slots, mismatches and unknown reads")
end
do
 local flags=loadmod('validators/entity-flags')
 local compat=dofile(root..'utils/version-compat.lua')
 local wall={valid=true,get_logistic_point=noop,name='stone-wall',type='wall',name_tag='original'}
 local record={entity_id=9,type=wall.type,name=wall.name}
 local readings={}
 local detail,unknown=flags.capture_source(wall,record,readings)
 assert(detail and unknown, 'source omitted a live name tag')
 record.name_tag=wall.name_tag
 assert(not flags.capture_source(wall,record,readings))
 local payload={schema_version='2.5.0',verification={entity_flags=readings}}
 assert(compat.check_payload_schema(payload))
 local function check() return flags.check_destination({record},{[9]=wall},readings) end
 env.game.get_entity_by_tag=function(tag)assert(tag=='original') return wall end
 assert(not check())
 env.game.get_entity_by_tag=function()return {} end
 detail,unknown=check()
 assert(detail:find('collision') and not unknown, 'tag owned by another entity passed')
 env.game.get_entity_by_tag=function()error('lookup failed')end
 detail,unknown=check()
 assert(detail:find('lookup failed') and unknown)
 env.game.get_entity_by_tag=nil
 record.name_tag=nil
 detail,unknown=check()
 assert(detail and unknown, 'tag omitted from payload passed')
 wall.name_tag=nil
 setmetatable(wall,{__index=function(_,key)if key=='name_tag'then error('read failed')end end})
 detail,unknown=flags.capture_source(wall,record,{})
 assert(detail:find('read failed') and unknown)
 record.name_tag='original'
 readings.entity_9.name_tag=nil
 assert(not compat.check_payload_schema(payload))
 detail,unknown=check()
 assert(detail and unknown, 'missing source name-tag evidence passed')
 print('PASS name tags require a source reading and the expected live owner')
end
do
 local flags=loadmod('validators/entity-flags')
 local compat=dofile(root..'utils/version-compat.lua')
 local filter={value={type='item',name='iron-plate',quality='normal',comparator='='},min=100,request_from='all'}
 local section={is_manual=true,group='',multiplier=1,active=true,filters_count=1,get_slot=function()return filter end}
 local chest={valid=true,type='logistic-container',name='requester-chest',
  get_logistic_point=function()return {{logistic_member_index=0,sections={section}}} end}
 -- The scanner leaves out a point it could not read, so the record alone proves nothing.
 local record={entity_id=5,type=chest.type,name=chest.name}
 local readings={}
 assert(not flags.capture_source(chest,record,readings) and #readings.entity_5.requests==1)
 local function check() return flags.check_destination({record},{[5]=chest},readings) end
 assert(not check())
 filter.request_from=nil
 local detail,unknown=check()
 assert(detail:find('slot 1 request_from differs: source=all live=false',1,true) and not unknown,detail)
 filter.request_from='all'
 local payload={schema_version=compat.transfer_schema(readings),verification={entity_flags=readings},
  platform={construction_requests={}},entities={record}}
 assert(payload.schema_version=='2.10.0' and compat.check_payload_schema(payload,true))
 assert(compat.transfer_schema({{requests={}},{hand={occupied=false}},{speaker={}}})=='2.10.0')
 record.logistic_sections={}
 for _,older in ipairs({'2.6.0','2.7.0','2.8.0','2.9.0'}) do
  payload.schema_version=older
  local accepted,reason=compat.check_payload_schema(payload,true)
  assert(not accepted and reason:find('logistic request',1,true) and compat.check_payload_schema(payload,false),older)
 end
 readings.entity_5.requests=nil
 detail,unknown=check()
 assert(detail:find('missing source reading',1,true) and unknown,'requests without a source reading passed')
 chest.get_logistic_point=function()error('lost point')end
 detail,unknown=flags.capture_source(chest,record,{})
 assert(detail:find('lost point',1,true) and unknown,'failed source read passed')
 print('PASS hand-set requests are measured on every entity and required by the transfer schema')
end
do
 local flags=loadmod('validators/entity-flags')
 local compat=dofile(root..'utils/version-compat.lua')
 for _,kind in ipairs({'lab','radar','roboport','locomotive','train-stop'}) do
  local machine={valid=true,get_logistic_point=noop,type=kind,name=kind,backer_name='Hellberg',energy=5}
  local record={entity_id=8,type=kind,name=kind,specific_data={energy=5}}
  local detail,unknown=flags.capture_source(machine,record,{})
  assert(detail=='LuaEntity.backer_name on '..kind..' #8 differs from source' and unknown,'a name left out of the export passed')
  record.backer_name=machine.backer_name
  local readings={}
  assert(not flags.capture_source(machine,record,readings) and readings.entity_8.backer_name=='Hellberg')
  local function check(text,expected)
   local detail,unknown=flags.check_destination({record},{[8]=machine},readings)
   if not text then assert(not detail,detail) return end
   assert(detail and detail:find(text,1,true) and unknown==expected,text..': '..tostring(detail))
  end
  check()
  machine.backer_name='MrMakeIt';check('differs: source=Hellberg live=MrMakeIt',false)
  machine.backer_name='';check('differs: source=Hellberg live=',false)
  machine.backer_name=nil;check('unreadable',true)
  machine.backer_name='Hellberg'
  record.backer_name='other';check('differs from source in payload',false)
  record.backer_name=nil;check('missing from the payload',true)
  record.backer_name='Hellberg'
  local payload={schema_version=compat.transfer_schema(readings),verification={entity_flags=readings},
   platform={construction_requests={}},entities={record}}
  assert(payload.schema_version=='2.12.0' and compat.check_payload_schema(payload,true))
  for _,older in ipairs({'2.6.0','2.10.0','2.11.0'}) do
   payload.schema_version=older
   local accepted,reason=compat.check_payload_schema(payload,true)
   assert(not accepted and reason:find('entity name',1,true) and compat.check_payload_schema(payload,false),older)
  end
  payload.schema_version='2.12.0'
  payload.entities={record,{entity_id=9,type=kind,name=kind}}
  local accepted,reason=compat.check_payload_schema(payload,true)
  assert(not accepted and reason:find('entity name',1,true),'a machine exported without its name was accepted')
  readings.entity_8.backer_name=nil
  check('missing source reading',true)
  machine.valid=false
  readings.entity_8.backer_name='Hellberg'
  check('no matching live entity',true)
  machine=setmetatable({valid=true,type=kind,name=kind,get_logistic_point=noop},{__index=function(_,key)if key=='backer_name' then error('read failed') end end})
  detail,unknown=flags.capture_source(machine,record,{})
  assert(detail:find('read failed',1,true) and unknown,'failed source read passed')
 end
 assert(compat.transfer_schema({{energy=0},{backer_name=''},{requests={}}})=='2.12.0','an empty name is a reading')
 print('PASS labs, radars, roboports, locomotives and train stops keep their names or refuse the transfer')
end
do
 local flags=loadmod('validators/entity-flags')
 local compat=dofile(root..'utils/version-compat.lua')
 local scanner=loadmod('export_scanners/connection-scanner')
 local handlers=loadmod('export_scanners/entity-handlers')
 -- The game returns item filters as tables of names and a chunk filter as its prototype, which has no quality.
 local chunk=setmetatable({name='metallic-asteroid-chunk'},{__index=function(_,key)error("LuaAsteroidChunkPrototype doesn't contain key "..key)end})
 local cases={
  {type='loader',slots={{name='iron-plate'},false,{name='iron-plate',quality='rare',comparator='>'},'copper-plate'},
   text='1:iron-plate/any/any 3:iron-plate/rare/> 4:copper-plate/normal/='},
  {type='loader-1x1',slots={{quality='rare',comparator='='}},text='1:any item/rare/='},
  {type='loader',slots={},text=''},
  {type='asteroid-collector',slots={chunk,false,chunk},text='1:metallic-asteroid-chunk/any/any 3:metallic-asteroid-chunk/any/any'},
  {type='splitter',filter={name='iron-plate',quality='rare',comparator='>'},text='1:iron-plate/rare/>'},
  {type='splitter',filter={name='iron-plate'},text='1:iron-plate/any/any'},
  {type='splitter',filter='iron-plate',text='1:iron-plate/normal/='},
  {type='lane-splitter',text=''}}
 for _,case in ipairs(cases)do
  local kind=case.type
  local entity={valid=true,get_logistic_point=noop,get_control_behavior=noop,type=kind,name=kind,splitter_filter=case.filter}
  if case.slots then
   entity.filter_slot_count=#case.slots
   entity.get_filter=function(i)return case.slots[i] or nil end
  end
  handlers.skip_belt_items=true
  local record={entity_id=11,type=kind,name=kind,specific_data=case.slots and {} or handlers.splitter(entity)}
  if case.slots then record.entity_filters=scanner.extract_entity_filters(entity)end
  local readings={}
  local detail=flags.capture_source(entity,record,readings)
  assert(not detail and readings.entity_11.slot_filters.filters==case.text,detail or readings.entity_11.slot_filters.filters)
  assert(not flags.check_destination({record},{[11]=entity},readings))
  local payload={schema_version=compat.transfer_schema(readings),verification={entity_flags=readings},
   platform={construction_requests={}},entities={record}}
  assert(payload.schema_version=='2.14.0' and compat.check_payload_schema(payload,true),kind)
  payload.schema_version='2.13.0'
  local accepted,reason=compat.check_payload_schema(payload,true)
  assert(not accepted and reason:find('loader, splitter or asteroid collector',1,true) and compat.check_payload_schema(payload,false),kind)
  local function check(text,expected)
   local failure,unknown=flags.check_destination({record},{[11]=entity},readings)
   assert(failure and failure:find(text,1,true) and (unknown==true)==expected,failure or 'a changed filter was approved')
  end
  if case.slots then
   entity.filter_slot_count=math.max(1,#case.slots)
   case.slots[1]={name='copper-plate',quality='normal',comparator='='}
  else entity.splitter_filter={name='copper-plate',quality='normal',comparator='='} end
  if kind~='asteroid-collector' then check('LuaEntity.filters on '..kind..' #11 differs: source='..case.text..' live=1:copper-plate/normal/=',false)
  else check('differs: source=1:metallic',false) end
  if case.slots then entity.get_filter=function()error('slot read failed')end;entity.filter_slot_count=1 else entity.splitter_filter={name=3} end
  check('unreadable',true)
  local lost,unknown=flags.capture_source(entity,record,{})
  assert(lost and lost:find('unreadable',1,true) and unknown,'a failed source read was approved')
 end
 assert(scanner.extract_infinity_filters({valid=true,type='infinity-container',infinity_container_filters={
  {name='iron-plate',quality='rare',count=5,mode='exactly',index=1}}})[1].quality=='rare','an infinity chest lost its quality')
 -- Once a circuit sets the filters, only the control and the presence of a wire are compared.
 for kind,setting in pairs({loader='circuit_set_filters',splitter='set_filter',['asteroid-collector']='set_filter'})do
  local wires,name=1,'iron-plate'
  local entity={valid=true,get_logistic_point=noop,type=kind,name=kind,filter_slot_count=1,get_control_behavior=function()return {[setting]=true}end,
   get_wire_connectors=function()return {{connection_count=wires}}end,get_filter=function()return {name=name}end}
  setmetatable(entity,{__index=function(_,key)if key=='splitter_filter'then return {name=name}end end})
  local record={entity_id=11,type=kind,name=kind,control_behavior={[setting]=true},circuit_connections={{target_entity_id=4}},
   specific_data={filter={name=name}},entity_filters={{index=1,name=name}}}
  local readings={}
  name='copper-plate';assert(not flags.capture_source(entity,record,readings),kind)
  name='steel-plate';assert(not flags.check_destination({record},{[11]=entity},readings),kind)
  wires=0;assert(flags.check_destination({record},{[11]=entity},readings):find('source=set by the circuit network live=1:steel-plate/any/any',1,true),kind)
  assert(flags.capture_source(entity,record,{}):find('differs from source in payload',1,true),kind)
 end
 local loader={valid=true,get_logistic_point=noop,get_control_behavior=noop,type='loader',name='loader',filter_slot_count=1,get_filter=function()return {name='iron-plate',quality='rare',comparator='='}end}
 local detail,unknown=flags.capture_source(loader,{entity_id=11,type='loader',name='loader'},{})
 assert(detail:find('differs from source in payload',1,true) and not unknown,'a filter missing from the payload was approved')
 print('PASS loader, splitter and asteroid collector filters match the original or refuse the transfer')
end
do
 local flags=loadmod('validators/entity-flags')
 local compat=dofile(root..'utils/version-compat.lua')
 local function copy(t) if type(t)~='table' then return t end local c={} for k,v in pairs(t) do c[k]=copy(v) end return c end
 local function setup(entity,record)
  entity.valid,entity.get_logistic_point,entity.name=true,noop,entity.type
  record.entity_id,record.type,record.name=4,entity.type,entity.type
  local readings={}
  local detail=flags.capture_source(entity,record,readings)
  assert(not detail,detail)
  local payload={schema_version=compat.transfer_schema(readings),verification={entity_flags=readings},
   platform={construction_requests={}},entities={record}}
  assert(payload.schema_version=='2.13.0' and compat.check_payload_schema(payload,true),entity.type)
  payload.schema_version='2.12.0'
  local accepted,reason=compat.check_payload_schema(payload,true)
  assert(not accepted and reason:find('platform name, burner or combinator',1,true) and compat.check_payload_schema(payload,false),entity.type)
  local function check(text,expected)
   local detail,unknown=flags.check_destination({record},{[4]=entity},readings)
   if not text then assert(not detail,detail) return end
   assert(detail and detail:find(text,1,true) and unknown==expected,text..': '..tostring(detail))
  end
  check()
  return check,readings.entity_4
 end

 local platform,resident={name='Alpha'},{name='Beta'}
 local hub={type='space-platform-hub',surface={platform=platform},force={platforms={platform,resident}}}
 local record={}
 local check,reading=setup(hub,record)
 for _,name in ipairs({'Alpha #1','Beta',''}) do
  platform.name=name;check('LuaSpacePlatform.name on space-platform-hub #4 differs: source=Alpha live='..name,false)
 end
 resident.name='Alpha'
 platform.name='Alpha #12';check()
 for _,name in ipairs({'Alpha two','Alpha #','Alpha #1x','Alpha#1'}) do
  platform.name=name;check('differs: source=Alpha live='..name,false)
 end
 platform.name=nil;check('LuaSpacePlatform on space-platform-hub #4 unreadable',true)
 reading.platform.name='';platform.name='Imported Platform #1';check('differs: source= live=Imported Platform #1',false)
 platform.name='';check()
 reading.platform.name='A.*%d';platform.name='Abc1 #1';resident.name='A.*%d';check('differs',false)
 reading.platform=nil;platform.name='Alpha';check('missing source reading',true)

 local params={operation='*',second_constant=0,first_signal_networks={red=true,green=true},second_signal_networks={red=true,green=true}}
 local control={parameters=params}
 local combinator={type='arithmetic-combinator',get_control_behavior=function() return control end}
 record={control_behavior={parameters=copy(params)}}
 check,reading=setup(combinator,record)
 params.first_constant=0;check()
 params.first_constant=1;check('parameters.first_constant on arithmetic-combinator #4 differs: source=false live=1',false)
 params.first_constant=nil;params.second_constant=nil;check('second_constant on arithmetic-combinator #4 differs: source=0 live=false',false)
 local full={operation='<<',first_signal={type='virtual',name='signal-A'},second_constant=-7,output_signal={name='iron-plate',quality='rare'},
  first_signal_networks={red=true,green=false},second_signal_networks={red=true,green=true}}
 for _,change in ipairs({
  {'operation',function(p) p.operation='>>' end},{'first_signal',function(p) p.first_signal.name='signal-B' end},
  {'first_signal',function(p) p.first_signal=nil p.first_constant=0 end},{'first_constant',function(p) p.first_constant=3 end},
  {'first_signal_networks',function(p) p.first_signal_networks.green=true end},{'second_constant',function(p) p.second_constant=7 end},
  {'second_signal',function(p) p.second_signal={name='coal'} end},{'second_signal_networks',function(p) p.second_signal_networks.red=false end},
  {'output_signal',function(p) p.output_signal.quality=nil end},{'output_signal',function(p) p.output_signal=nil end},
 }) do
  control.parameters=copy(full);record={control_behavior={parameters=copy(full)}}
  check=setup(combinator,record)
  change[2](control.parameters);check('parameters.'..change[1]..' on arithmetic-combinator #4 differs: source=',false)
  control.parameters=copy(full);change[2](record.control_behavior.parameters);check('parameters.'..change[1]..' on arithmetic-combinator #4 differs from source in payload',false)
 end
 control.parameters=copy(full);record={control_behavior={parameters=copy(full)}}
 check,reading=setup(combinator,record)
 control.parameters=nil;check('unreadable',true)
 control.parameters=copy(full);control.parameters.first_signal_networks=nil;check('unreadable',true)
 control.parameters=copy(full);record.control_behavior=nil;check('missing from the payload',true)
 record.control_behavior={parameters=copy(full)};reading.arithmetic.output_signal=nil;check('output_signal on arithmetic-combinator #4 missing source reading',true)
 record.control_behavior.parameters.second_constant=8
 local detail,unknown=flags.capture_source(combinator,record,{})
 assert(detail:find('second_constant on arithmetic-combinator #4 differs from source in payload',1,true) and not unknown)

 local function prototype(name) return {name=name} end
 local burner={currently_burning={name=prototype('coal'),quality=prototype('normal')},remaining_burning_fuel=483440.5,heat=640}
 local boiler={type='boiler',burner=burner}
 record={specific_data={burner={currently_burning={name='coal',quality='normal'},remaining_burning_fuel=483440.5,heat=640}}}
 check,reading=setup(boiler,record)
 burner.remaining_burning_fuel=469440.5;check('LuaBurner.remaining_burning_fuel on boiler #4 differs: source=483440.5 live=469440.5',false)
 burner.remaining_burning_fuel=nil;check('unreadable',true)
 burner.remaining_burning_fuel=483440.5;burner.heat=0;check('LuaBurner.heat on boiler #4 differs: source=640 live=0',false)
 burner.heat=640;burner.currently_burning.quality=prototype('rare');check('currently_burning on boiler #4 differs: source=coal/normal live=coal/rare',false)
 burner.currently_burning=nil;check('currently_burning on boiler #4 differs: source=coal/normal live=false',false)
 burner.currently_burning={name=prototype('coal'),quality=prototype('normal')}
 record.specific_data.burner.heat=nil;check('missing from the payload',true)
 record.specific_data.burner.heat=1;check('LuaBurner.heat on boiler #4 differs from source in payload',false)
 record.specific_data.burner=nil;check('missing from the payload',true)
 record.specific_data.burner={currently_burning={name='coal',quality='normal'},remaining_burning_fuel=483440.5,heat=640}
 reading.burner=nil;check('missing source reading',true)
 burner.currently_burning=nil;burner.remaining_burning_fuel=0;record.specific_data.burner={remaining_burning_fuel=0,heat=640}
 check=setup(boiler,record)
 burner.currently_burning={name=prototype('wood'),quality=prototype('normal')};check('currently_burning on boiler #4 differs: source=false live=wood/normal',false)
 boiler.valid=false;check('no matching live entity',true)
 -- The lock stopped the beacons, which cut the heat. The heat from before it counts.
 local hot={heat=1778,remaining_burning_fuel=0}
 local lock_heat={before=46000,locked=1778}
 local chamber={valid=true,get_logistic_point=noop,type='assembling-machine',name='biochamber',unit_number=9,burner=hot}
 local saved={entity_id=9,type=chamber.type,name=chamber.name,specific_data={burner={remaining_burning_fuel=0,heat=46000}}}
 local taken={}
 assert(not flags.capture_source(chamber,saved,taken,lock_heat) and taken.entity_9.burner.heat==46000)
 hot.heat=46000;assert(not flags.check_destination({saved},{[9]=chamber},taken))
 hot.heat=8889;assert(flags.check_destination({saved},{[9]=chamber},taken):find('LuaBurner.heat on biochamber #9 differs: source=46000 live=8889',1,true))
 for _,heat in ipairs({0,1777,1779,46000})do
  hot.heat=heat;local detail,unknown=flags.capture_source(chamber,saved,{},lock_heat)
  assert(detail:find('heat changed on the locked platform',1,true) and unknown,heat)
 end
 print('PASS platform names, arithmetic combinators and burners match the original or refuse the transfer')
end
do
 local flags=loadmod('validators/entity-flags')
 local compat=dofile(root..'utils/version-compat.lua')
 local store={valid=true,get_logistic_point=noop,type='accumulator',name='accumulator',energy=3998050.0000001662}
 local record={entity_id=6,type=store.type,name=store.name,specific_data={energy=store.energy}}
 local readings={}
 assert(not flags.capture_source(store,record,readings) and readings.entity_6.energy==store.energy)
 local function check(text,expected)
  local detail,unknown=flags.check_destination({record},{[6]=store},readings)
  if not text then assert(not detail,detail) return end
  assert(detail and detail:find(text,1,true) and unknown==expected,text..': '..tostring(detail))
 end
 check()
 for _,energy in ipairs({3998050,3998050.5,0,5000000}) do
  store.energy=energy
  check('LuaEntity.energy on accumulator #6 differs: source=3998050.00000016',false)
 end
 store.energy=readings.entity_6.energy
 local payload={schema_version=compat.transfer_schema(readings),verification={entity_flags=readings},
  platform={construction_requests={}},entities={record}}
 assert(payload.schema_version=='2.11.0' and compat.check_payload_schema(payload,true))
 assert(compat.transfer_schema({{energy=0},{requests={}},{hand={occupied=false}},{speaker={}}})=='2.11.0')
 for _,older in ipairs({'2.6.0','2.7.0','2.8.0','2.9.0','2.10.0'}) do
  payload.schema_version=older
  local accepted,reason=compat.check_payload_schema(payload,true)
  assert(not accepted and reason:find('accumulator charge',1,true) and compat.check_payload_schema(payload,false),older)
 end
 record.specific_data.energy=1
 check('differs from source in payload',false)
 record.specific_data.energy=nil
 check('missing from the payload',true)
 record.specific_data.energy=store.energy
 readings.entity_6.energy=nil
 check('missing source reading',true)
 store.energy=nil
 check('unreadable',true)
 local detail,unknown=flags.capture_source(store,record,{})
 assert(detail:find('unreadable',1,true) and unknown,'failed source read passed')
 store.valid=false
 check('no matching live entity',true)
 -- An empty store is a reading, not a missing one.
 local empty={valid=true,get_logistic_point=noop,type='roboport',name='roboport',energy=0}
 readings={}
 assert(not flags.capture_source(empty,{entity_id=7,type='roboport',name='roboport',specific_data={energy=0}},readings))
 assert(readings.entity_7.energy==0)
 print('PASS stored energy must match its source reading exactly, and an unread charge is unknown')
end
do
 local requests = loadmod('core/construction-requests')
 local compat = dofile(root..'utils/version-compat.lua')
 local old = {schema_version='2.3.0',verification={entity_flags={}}}
 assert(compat.check_payload_schema(old) and not compat.check_payload_schema(old,true),
  'a legacy file can be imported but cannot authorize source deletion')
 local definesBefore = env.defines
 env.defines = {logistic_section_type={request_missing_materials_controlled=3}}
 local section = {type=3,active=true,filters_count=1}
 local hub = {request_missing_construction_materials=true,get_requester_point=function()return {sections={section}} end}
 local function slot(quality)
  return {value={name='iron-plate',quality=quality,comparator='='},min=0}
 end
 section.get_slot=function()return slot('rare') end
 local source = assert(requests.capture(hub))
 local job={target_platform={valid=true,hub=hub},platform_data={platform={construction_requests=source}}}
 assert(not requests.check(job))
 section.get_slot=function()return slot('normal') end
 local detail,unknown = requests.check(job)
 assert(detail:find('iron%-plate/rare') and not unknown, 'different quality accepted')
 section.get_slot=function()error('failed slot read')end
 assert(not requests.capture(hub))
 detail,unknown=requests.check(job)
 assert(detail and unknown,'failed read accepted as empty')
 -- Leaving a planet empties a cancelled request in front of a remaining one.
 section.filters_count=2
 section.get_slot=function(i)return i==1 and {} or slot('rare') end
 assert(not requests.check(job),'an emptied slot blocked the transfer')
 for _,partial in ipairs({{min=0},{request_from='all'},{value={name='iron-plate'},min=1}}) do
  section.get_slot=function(i)return i==1 and partial or slot('rare') end
  assert(not requests.capture(hub),'partial slot accepted as empty')
 end
 section.get_slot=function(i)if i==2 then return slot('rare') end end
 assert(not requests.capture(hub),'missing slot reading accepted as empty')
 section.filters_count=0
 job.platform_data.platform.construction_requests = assert(requests.capture(hub))
 assert(not requests.check(job),'measured empty set rejected')
 job.platform_data.platform.construction_requests=nil
 detail,unknown=requests.check(job)
 assert(detail and unknown,'missing source reading accepted as empty')
 env.defines = definesBefore
 print('PASS automatic zero requests distinguish quality, failed reads and measured empty sets')
end
local function deep(t) if type(t)~='table' then return t end local c={} for k,v in pairs(t) do c[k]=deep(v) end return c end
-- One ghost whose blueprint is the given record. A paste writes the pasted record back.
local function blueprints(ghost,record,others)
 local state={record=record,inventories=0}
 ghost.bounding_box,ghost.force={},'player'
 ghost.surface=ghost.surface or {ignore_surface_conditions=false,find_entities_filtered=function()return others or {} end}
 env.defines={build_mode={forced=2}}
 env.game.create_inventory=function()
  state.inventories=state.inventories+1
  local pasted
  return {destroy=function()state.inventories=state.inventories-1 end,{set_stack=noop,
   create_blueprint=function(options)
    local reach=options.area[2][1]-ghost.position.x
    return {{},reach>=(state.offset or 0) and ghost or {}}
   end,
   get_blueprint_entities=function()
    local entity=deep(state.record);entity.entity_number,entity.position,entity.wires=2,{x=1,y=2},{{1,1,2,1}}
    return {{name='wooden-chest'},entity}
   end,
   set_blueprint_entities=function(list)assert(#list==1);pasted=deep(list[1])end,
   build_blueprint=function(options)
    assert(ghost.surface.ignore_surface_conditions and options.build_mode==2 and options.raise_built==false)
    if state.fail then error('paste failed')end
    if state.under and not state.under.to_be_deconstructed() then return {} end
    pasted.entity_number,pasted.position=nil,nil
    state.record=pasted
    return {ghost,state.floor}
   end}}
 end
 return state
end
do
 local flags=loadmod('validators/entity-flags')
 local compat=dofile(root..'utils/version-compat.lua')
 local settings=loadmod('utils/ghost-settings')
 local definesBefore=env.defines
 local function machine(name,x,marked)
  local m={name=name,type='container',position={x=x,y=3},marks=0}
  m.to_be_deconstructed=function()return marked end
  m.order_deconstruction=function()marked=true;m.marks=m.marks+1 end
  return m
 end
 local function original()return {name='assembling-machine-3',recipe='electronic-circuit',recipe_quality='rare',
  control_behavior={circuit_enabled=true,circuit_condition={constant=1/3,comparator='>'}}}end
 local ghost={valid=true,get_logistic_point=noop,type='entity-ghost',ghost_name='assembling-machine-3',ghost_type='inserter',position={x=9.5,y=7.5},
  item_requests={},insert_plan={},pickup_from_left_lane=false,pickup_from_right_lane=true}
 local state=blueprints(ghost,original(),{machine('steel-chest',9.5,true),machine('steel-chest',10.5,false),{type='tile-ghost'}})
 local saved=settings.read(ghost)
 assert(saved.blueprint.entity_number==nil and saved.blueprint.position==nil and saved.blueprint.wires==nil and state.inventories==0)
 assert(saved.removals['steel-chest 9.50 3.00'] and count(saved.removals)==1 and saved.pickup_from_left_lane==false)
 local record={entity_id=8,type='entity-ghost',specific_data={ghost_name=ghost.ghost_name,insert_plan={},ghost_settings=deep(saved)}}
 local readings={}
 local detail,unknown=flags.capture_source(ghost,record,readings)
 assert(not detail,detail)
 local function check(text,expected)
  detail,unknown=flags.check_destination({record},{[8]=ghost},readings)
  if not text then assert(not detail,detail);return end
  assert(detail and detail:find(text,1,true) and (unknown==true)==expected,detail or 'a changed ghost was approved')
 end
 check()
 state.offset=2;check() -- a shape that does not cover its own position
 state.offset=9;check('no blueprint entry was found for this ghost',true)
 state.offset=nil
 local payload={schema_version=compat.transfer_schema(readings),verification={entity_flags=readings},platform={construction_requests={}},entities={record}}
 assert(payload.schema_version=='2.15.0' and compat.check_payload_schema(payload,true))
 payload.schema_version='2.14.0'
 local accepted,reason=compat.check_payload_schema(payload,true)
 assert(not accepted and reason:find('ghost setting',1,true) and compat.check_payload_schema(payload,false))
 state.record.recipe='iron-gear-wheel'
 check('Ghost setting recipe on entity-ghost #8 differs: source=electronic-circuit live=iron-gear-wheel',false)
 state.record.recipe=nil
 check('source=electronic-circuit live=nothing',false)
 state.record=original();state.record.bar=4
 check('Ghost setting bar on entity-ghost #8 differs: source=nothing live=4',false)
 state.record=original();state.record.control_behavior.circuit_condition.constant=0.33333
 check('Ghost setting control_behavior',false)
 state.record=original();ghost.pickup_from_left_lane=true
 check('Ghost setting pickup_from_left_lane on entity-ghost #8 differs: source=false live=true',false)
 ghost.pickup_from_left_lane=false
 record.specific_data.ghost_settings.blueprint.recipe='iron-gear-wheel'
 check('source=electronic-circuit payload=iron-gear-wheel',false)
 assert(flags.capture_source(ghost,record,{}):find('payload=iron-gear-wheel',1,true),'the source approved a payload with another recipe')
 record.specific_data.ghost_settings=nil
 check('missing from the payload',true)
 detail,unknown=flags.capture_source(ghost,record,{})
 assert(detail and unknown,'a ghost whose settings could not be saved was approved')
 record.specific_data.ghost_settings=deep(saved)
 readings.entity_8.ghost_settings=nil
 check('missing source reading',true)
 readings={};assert(not flags.capture_source(ghost,record,readings))
 local find=ghost.surface.find_entities_filtered
 ghost.surface.find_entities_filtered=function()error('read failed')end
 check('read failed',true)
 ghost.surface.find_entities_filtered=find

 -- A list the destination already had may differ. One the ship brought may not.
 local function lists(fuel,ore)
  local function section(group,amount)return {index=1,group=group,multiplier=2,filters={{index=1,name='coal',count=amount}}}end
  local with=original();with.control_behavior.sections={sections={section('fuel',fuel),section('ore',ore),section(nil,3)}}
  return with
 end
 state.record=lists(100,7)
 record.specific_data.ghost_settings=settings.read(ghost)
 readings={};assert(not flags.capture_source(ghost,record,readings));check()
 ghost.force={name='player'}
 local groups={player={joined={fuel=true},created={ore=true}}}
 local function arrived(altered)
  state.record=altered
  return flags.check_destination({record},{[8]=ghost},readings,groups)
 end
 assert(not arrived(lists(200,7)),'a ghost that joined a list was refused')
 detail=arrived(lists(100,8))
 assert(detail:find('Ghost setting list ore on entity-ghost #8 differs',1,true),detail)
 for _,alter in ipairs({function(s)s[1].multiplier=1 end,function(s)s[1].group='iron' end,function(s)s[3].filters[1].count=4 end}) do
  local other=lists(200,7);alter(other.control_behavior.sections.sections)
  detail=arrived(other)
  assert(detail and detail:find('Ghost setting control_behavior',1,true) or detail:find('Ghost setting list iron',1,true),tostring(detail))
 end
 groups={blue=groups.player}
 assert(arrived(lists(200,7)):find('Ghost setting list fuel',1,true),'a changed list passed without proof that the destination had it')
 state.record=original();record.specific_data.ghost_settings=deep(saved)
 readings={};assert(not flags.capture_source(ghost,record,readings));check()

 -- The copy starts bare, on the same two chests, neither of them marked.
 local marked,beside=machine('steel-chest',9.5,false),machine('steel-chest',10.5,false)
 local copy={valid=true,get_logistic_point=noop,type='entity-ghost',ghost_name=ghost.ghost_name,ghost_type='inserter',position=ghost.position,item_requests={},insert_plan={},
  pickup_from_left_lane=true,pickup_from_right_lane=true,controls=0,filters={}}
 copy.get_or_create_control_behavior=function()copy.controls=copy.controls+1 end
 copy.set_filter=function(i,name)copy.filters[i]=name end
 state=blueprints(copy,{name=ghost.ghost_name},{marked,beside})
 state.floor={valid=true,destroy=function()state.swept=true end}
 local function live() return flags.check_destination({record},{[8]=copy},readings) end
 state.under=marked -- the game skips the paste until this machine is marked
 assert(live(),'a bare copy was approved')
 settings.write(copy,record.specific_data.ghost_settings)
 assert(not live(),live())
 assert(marked.marks==1 and beside.marks==0,'the wrong machine was marked for removal')
 assert(state.swept and state.inventories==0 and copy.controls==1 and copy.surface.ignore_surface_conditions==false)
 state.fail=true
 assert(not pcall(settings.write,copy,record.specific_data.ghost_settings))
 assert(copy.surface.ignore_surface_conditions==false and state.inventories==0,'a failed paste left the surface or inventory changed')
 state.fail=false
 settings.write(copy,{blueprint={name='asteroid-collector',['chunk-filter']={{index=3,name='oxide-asteroid-chunk'}}}})
 assert(copy.filters[3]=='oxide-asteroid-chunk')
 state.record=nil;state.fail=true
 settings.write(copy,{blueprint={name='steel-chest',quality='rare',direction=4}})
 env.defines=definesBefore
 print('PASS each ghost keeps every setting of its blueprint, its lanes and the removals under it, or refuses the transfer')
end
do
 local flags=loadmod('validators/entity-flags')
 local compat=dofile(root..'utils/version-compat.lua')
 local a={name="speed-module",quality="normal",count=1}
 local b={name="efficiency-module",quality="uncommon",count=1}
 local ghost={valid=true,get_logistic_point=noop,type="entity-ghost",ghost_name="assembling-machine-3",position={x=9.5,y=7.5},
  item_requests={a,b},insert_plan={{},{}}}
 local record={entity_id=8,type=ghost.type,specific_data={ghost_name=ghost.ghost_name,insert_plan=ghost.insert_plan}}
 local readings={}
 blueprints(ghost,{name=ghost.ghost_name})
 record.specific_data.ghost_settings=loadmod('utils/ghost-settings').read(ghost)
 assert(not flags.capture_source(ghost,record,readings))
 local function check() return flags.check_destination({record},{[8]=ghost},readings) end
 local function refused(unknown)
  local detail,unavailable=check()
  assert(detail and unavailable==unknown,'expected ghost refusal with unavailable='..tostring(unknown))
 end
 assert(compat.check_payload_schema({schema_version='2.4.0',verification={entity_flags=readings}}))
 assert(not compat.check_payload_schema({schema_version='2.4.0',verification={entity_flags={entity_7={pickup_from_left_lane=true}}}}))
 ghost.item_requests={b,a}
 assert(not check(),'equivalent requests reordered by the engine')
 ghost.position.x=14.5
 refused(false)
 ghost.position.x=9.5
 for _,replacement in ipairs({
  {name=a.name,quality="rare",count=1}, {name=a.name,quality=a.quality,count=2},
  {name="productivity-module",quality=a.quality,count=1},
 }) do
  ghost.item_requests={b,replacement}
  refused(false)
 end
 ghost.item_requests=nil
 refused(true)
 local err,unknown=flags.capture_source(ghost,record,{})
 assert(err and unknown,'missing source requests treated as empty')
 ghost.item_requests={}
 refused(false)
 readings.entity_8.ghost.requests[1].quality=nil
 refused(true)
 readings={}
 refused(true)
 ghost.insert_plan={}
 record.specific_data.insert_plan=nil
 assert(not flags.capture_source(ghost,record,readings) and not check(),'an observed empty plan must transfer')
 ghost.item_requests={a}
 refused(false)
 print('PASS each ghost retains its own requests, including quality and count, or refuses a missing or changed reading')
end
local validation=loadmod('validators/transfer-validation')
local entity={valid=true,get_logistic_point=noop,name='steel-chest',type='container',unit_number=1,position={x=0,y=0},fluids_count=0}
env.defines={inventory={chest=1}}
local inventory={{valid_for_read=true,prototype={type='item'},name='iron-plate',count=10,quality={name='normal'}}}
inventory.get_contents=function()return {{name='iron-plate',count=inventory[1].count,quality='normal'}}end
inventory.valid=true;inventory.is_empty=function()return false end
entity.get_max_inventory_index=function()return 1 end
entity.get_inventory=function()return inventory end
entity.get_inventory_name=function()return 'chest' end
local surface={valid=true,find_entities_filtered=function(filter)if filter.type=='item-entity'then return {}end return {entity}end}
local function gate(expected)return validation.validate_import(surface,{item_counts=expected,fluid_counts={}},{strict=true})end
-- Control: source code's actual scanner/counter sees inventory quantities.
assert(counter.count_entity_items(entity)['iron-plate']==10)
assert(gate({['iron-plate']=10})==true)
-- Required engine read errors must remain unavailable, even with empty expectations.
entity.get_max_inventory_index=function()error('injected engine read failure')end
logs={};local ok,r=gate({});assert(not ok and r.measurementAvailable==false and r.actualItemCounts==nil and #logs>0)
print('PASS read error + empty expectation: success='..tostring(ok)..' unavailable='..tostring(r.measurementAvailable==false))
-- A serializer helper omission must not also hide quantities from the independent counter.
entity.get_max_inventory_index=function()return 1 end
-- Quantity reads preserve quality and deduplicate aliased inventory slots.
local original_contents=inventory.get_contents
inventory.get_contents=function()return {
 {name='iron-plate',count=3,quality='normal'},
 {name='iron-plate',count=7,quality='legendary'},
}end
entity.get_max_inventory_index=function()return 2 end
local quantities=counter.count_entity_items(entity)
assert(quantities['iron-plate']==3 and quantities[gu.make_quality_key('iron-plate','legendary')]==7)
assert(sum(quantities)==10)
inventory.get_contents=original_contents
entity.get_max_inventory_index=function()return 1 end
local line={valid=true,get_contents=function()return {{name='iron-plate',count=4,quality='rare'}}end}
local belt={valid=true,name='transport-belt',type='transport-belt',get_max_transport_line_index=function()return 2 end,
 get_transport_line=function()return line end}
assert(counter.count_entity_items(belt,'belts')[gu.make_quality_key('iron-plate','rare')]==8)
line.get_contents=function()error('injected belt read failure')end
assert(not pcall(counter.count_entity_items,belt,'belts'))
local stack={valid_for_read=true,name='iron-plate',count=2,quality={name='uncommon'}}
assert(counter.count_entity_items({valid=true,name='inserter',type='inserter',held_stack=stack},'held')[gu.make_quality_key('iron-plate','uncommon')]==2)
assert(counter.count_entity_items({valid=true,name='item-on-ground',type='item-entity',stack=stack},'ground')[gu.make_quality_key('iron-plate','uncommon')]==2)
local fluid_entity={valid=true,name='pipe',fluids_count=1,has_fluid_segment=function()return true end,
 get_fluid_segment_id=function()return 42 end,
 get_fluid_segment_fluid=function()return {name='water',amount=12,temperature=15}end}
local fluid_state={counted_segments={}}
assert(sum(counter.count_entity_fluids(fluid_entity,fluid_state))==12)
assert(sum(counter.count_entity_fluids(fluid_entity,fluid_state))==0)
fluid_entity.get_fluid_segment_fluid=function()error('injected fluid read failure')end
assert(not pcall(counter.count_entity_fluids,fluid_entity,{counted_segments={}}))
print('PASS quality, inventory alias, belt, held, ground and shared-fluid quantity reads')
do
 local flags=loadmod("validators/entity-flags")
 local function magazine(n) return {valid_for_read=true,name="firearm-magazine",quality={name="rare"},count=1,ammo=n} end
 local inv={magazine(7),magazine(3),valid=true}
 local chest={valid=true,get_logistic_point=noop,type="container",name="steel-chest",get_inventory=function()return inv end}
 local items={}
 for i,stack in ipairs(inv) do items[i]={slot=i,name=stack.name,count=1,quality="rare",ammo=stack.ammo} end
 local rec={entity_id=12,type=chest.type,name=chest.name,specific_data={inventories={{items=items}}}}
 local readings={}
 assert(not flags.capture_source(chest,rec,readings))
 local function check() return flags.check_destination({rec},{[12]=chest},readings) end
 assert(not check())
 inv[1].ammo,inv[2].ammo=3,7
 assert(check():find("ammo"),"equal totals hid swapped rounds")
 inv[1].ammo,inv[2].ammo=7,3
 items[1].ammo=3
 assert(check() and flags.capture_source(chest,rec,{}),"payload change escaped comparison")
 items[1].ammo=7
 inv[1].ammo=nil
 local detail,unknown=check()
 assert(detail and unknown,"unknown rounds cannot pass")
end
local original=scanner.extract_all_inventories
scanner.extract_all_inventories=function()return {}end
local data={entity_id=1,name=entity.name,type=entity.type,specific_data={inventories=scanner.extract_all_inventories(entity)}}
local acc=accumulator.new({segments={}});accumulator.record(acc,entity,data)
assert(not accumulator.verdict(acc).ok)
assert(not gate(verification.count_all_items({data})))
print('PASS injected shared extractor omission: 10 physical items, source and destination both reject')
scanner.extract_all_inventories=original
-- Physical count read failure in accumulator, with empty serialized record.
entity.get_max_inventory_index=function()error('injected engine read failure')end
acc=accumulator.new({segments={}});accumulator.record(acc,entity,data);assert(not accumulator.verdict(acc).ok)
print('PASS source read error + empty serialized quantity: cargo integrity rejects')
entity.get_max_inventory_index=function()return 1 end
entity.name_tag,data.name_tag='belt-sweep','belt-sweep'
acc=accumulator.new({segments={}});accumulator.record(acc,entity,data);accumulator.record(acc,entity,data,nil,true)
assert(acc.entity_flags.entity_1.name_tag=='belt-sweep' and not acc.flag_error,'belt sweep invalidated the first tag reading')
entity.name_tag,data.name_tag=nil,nil
local repeat_totals=accumulator.verdict(acc).totals
assert(repeat_totals.physical_items['iron-plate']==20,'a repeat read must still add the cargo it read')
print('PASS a repeat read of the same entity adds its cargo')
-- Drive actual run_phase2 through expected-count adjustments and actual validator.
-- Stop immediately at store_validation_result to exclude activation and other mocked boundaries.
local stub=setmetatable({},{__index=function()return noop end})
for _,name in ipairs({'import_phases/entity_state_restoration','import_phases/belt_restoration','import_phases/belt_batches','import_phases/active_state_restoration','import_phases/latch_rearm','import_phases/platform_hub_mapping','utils/debug-export','utils/platform-schedule','export_scanners/entity-scanner','core/gateway','utils/phase-profiler','utils/phase-recorder','utils/transaction-history','core/job-results'})do cache[name]=stub end
cache['core/deserializer']={new_item_state_session=function()return {applied=0,declined=0,failed=0}end,release_item_state_session=noop}
local fluid_result={count=0}
cache['import_phases/fluid_restoration']={restore=function()return fluid_result end}
local completion=loadmod('core/import-completion')
local captured
validation.store_validation_result=function(_,result)captured=result;error('REVIEW_BOUNDARY')end
local function run(label,items,fluids,fel,iol,rejected,expected_success,forced_hook)
 inventory[1].count=5
 entity.fluids_count=0
 if fluids then
  entity.fluids_count=1;entity.has_fluid_segment=function()return false end
  entity.get_fluid=function()return {name='water',temperature=15,amount=5}end
 end
 fluid_result={count=0,write_rejected=rejected}
 local job={job_id='probe',transfer_id='review',started_tick=90,metrics={},entity_map={},entities_to_create={},platform_name='review',total_entities=1,target_surface=surface,platform_data={verification={item_counts=items or {['iron-plate']=5},fluid_counts=fluids or {}}},failed_entity_losses=fel,inventory_overflow_losses=iol}
 job.platform_data.platform={construction_requests={enabled=false,size=0,zeros={}}}
 job.target_platform={valid=true,hub={request_missing_construction_materials=false,get_requester_point=function()return {sections={}}end}}
 job.test_forced_entity_failure=forced_hook
 captured=nil
 local good,err
 -- Drain bounded phase visits to the actual validation boundary. Inventory batching
 -- may yield before the held-item and final validation phases; a fixed three calls
 -- tests scheduler layout instead of the cargo rejection invariant below.
 for _=1,10 do
  good,err=pcall(completion.run_phase2,job)
  if not good then break end
  env.game.tick=env.game.tick+1
 end
 assert(not good and tostring(err):find('REVIEW_BOUNDARY',1,true),tostring(err))
 assert(captured and captured.success==expected_success,label)
 print('PASS '..label..': success='..tostring(captured.success)..' expectedItems='..captured.totalExpectedItems..' actualItems='..captured.totalActualItems..' expectedFluids='..captured.totalExpectedFluids..' actualFluids='..captured.totalActualFluids)
end
run('unadjusted item shortage rejects',{['iron-plate']=10},nil,nil,nil,nil,false)
run('failed entity loss rejected',{['iron-plate']=10},nil,{entity_count=1,items={['iron-plate']=5},total_items=5},nil,nil,false)
run('inventory overflow rejected',{['iron-plate']=10},nil,nil,{items={['iron-plate']=5},total=5},nil,false)
run('dump slot surplus is left out of the expected totals',{['iron-plate']=10},nil,nil,{items={['iron-plate']=5},total=5,dump_items={['iron-plate']=5},entities={}},nil,true)
run('dump slot surplus does not cover another shortage',{['iron-plate']=12},nil,nil,{items={['iron-plate']=5},total=5,dump_items={['iron-plate']=5},entities={}},nil,false)
run('unadjusted fluid shortage rejects',nil,{['water@15.0C']=10},nil,nil,nil,false)
run('rejected fluid write rejected',nil,{['water@15.0C']=10},nil,nil,{water=5},false)
run('forced hook follows ordinary failure policy',{['iron-plate']=10},nil,{entity_count=1,items={['iron-plate']=5},total_items=5},nil,nil,false,true)
run('failed empty entity rejects',nil,nil,{entity_count=1,items={},total_items=0},nil,nil,false)
print('All cargo-integrity regressions passed; no live state was changed.')

