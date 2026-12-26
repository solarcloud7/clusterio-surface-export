-- Cargo-integrity regressions: production Lua with deterministic fake engine objects.
-- No live game, restoration APIs, event transport, or source deletion is exercised.
local root='docker/seed-data/external_plugins/surface_export/module/'
local cache, logs = {}, {}
local function noop() end
local function logged(pattern) for _,line in ipairs(logs) do if line:find(pattern) then return true end end end
local function none() return 0 end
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
local util={round_position=gu.round_position,QUALITY_NORMAL='normal',HIGH_TEMP_THRESHOLD=10000,make_quality_key=gu.make_quality_key,make_fluid_temp_key=gu.make_fluid_temp_key,parse_fluid_temp_key=gu.parse_fluid_temp_key,sum_items=sum,sum_fluids=sum}
cache['utils/util']=util
cache['export_scanners/fluid-registry']={}
cache['utils/operation-timing']={start=noop,stop=noop,fail=noop,finish=noop}
local scanner=loadmod('export_scanners/inventory-scanner')
local counter=loadmod('validators/cargo-counter')
local verification=loadmod('validators/verification')
local accumulator=loadmod('export_scanners/source-cargo-integrity')
do
 local inserter={valid=true,get_logistic_point=noop,get_upgrade_target=noop,to_be_deconstructed=noop,get_max_inventory_index=none,get_control_behavior=noop,name='burner-inserter',type='inserter',unit_number=7,fluids_count=0,
  use_filters=false,filter_slot_count=0,
  position={x=1.5,y=0.5},held_stack={valid=true,valid_for_read=false},
  get_max_inventory_index=function()return 0 end,pickup_from_left_lane=false,pickup_from_right_lane=true}
 local function census(value)
  local state=accumulator.new({segments={}})
  accumulator.record(state,inserter,{entity_id=7,name=inserter.name,type=inserter.type,position=inserter.position,
   specific_data={pickup_from_left_lane=value,pickup_from_right_lane=true,use_filters=false}})
  return accumulator.verdict(state),state.entity_flags
 end
 local verified,readings=census(false)
 assert(verified.ok and readings.entity_7.pickup_from_left_lane==false)
 local flags=loadmod('validators/entity-flags')
 local record={entity_id=7,name=inserter.name,type='inserter',position=inserter.position,specific_data={pickup_from_left_lane=false,pickup_from_right_lane=true,use_filters=false}}
 assert(not flags.check_destination({record},{[7]=inserter},readings))
 inserter.pickup_from_right_lane=false
 assert(flags.check_destination({record},{[7]=inserter},readings):find("burner-inserter at (1.5, 0.5) differs in its pickup from the right lane: original yes, copy no",1,true))
 inserter.pickup_from_right_lane=true
 assert(flags.check_destination({},{},readings), 'missing destination record passed')
 assert(flags.check_destination({record,record},{[7]=inserter},readings), 'duplicate destination passed')
 local omitted=census(nil)
 assert(not omitted.ok and not omitted.measurementAvailable and omitted.flagError:find('The pickup from the left lane of burner-inserter at (1.5, 0.5) is missing',1,true))
 local flipped=census(true)
 assert(not flipped.ok and flipped.measurementAvailable and flipped.flagError:find('was not saved',1,true))
 inserter.pickup_from_left_lane=nil
 setmetatable(inserter,{__index=function(_,key)if key=='pickup_from_left_lane'then error('injected read error')end end})
 local unreadable=census(false)
 assert(not unreadable.ok and not unreadable.measurementAvailable and unreadable.flagError:find('The pickup from the left lane of burner-inserter at (1.5, 0.5) could not be read',1,true)
  and not unreadable.flagError:find('injected',1,true) and logged('burner%-inserter at %(1%.5, 0%.5%) could not be read: .*injected read error'))
 print('PASS source refuses omitted, flipped or unreadable inserter state even with no cargo')
end
do
 local flags=loadmod('validators/entity-flags')
 local stack={valid=true,valid_for_read=true,name="firearm-magazine",count=1,quality={name="rare"},
  prototype={type="ammo"},is_ammo=true,is_tool=false,ammo=7,health=1,spoil_percent=0}
 local arm={valid=true,get_logistic_point=noop,get_upgrade_target=noop,to_be_deconstructed=noop,get_max_inventory_index=none,get_control_behavior=noop,type="inserter",name="inserter",position={x=1.5,y=2.5},held_stack=stack,
  use_filters=false,filter_slot_count=0,
  pickup_from_left_lane=true,pickup_from_right_lane=false}
 local data={pickup_from_left_lane=true,pickup_from_right_lane=false,use_filters=false,held_item=scanner.extract_inserter_held_item(arm)}
 local record={entity_id=9,type="inserter",name="inserter",position={x=1.5,y=2.5},specific_data=data}
 local readings={}
 assert(not flags.capture_source(arm,record,readings))
 local function check(field,unknown)
  local reason,missing=flags.check_destination({record},{[9]=arm},readings)
  if not field then assert(not reason,reason);return end
  assert(reason and reason:find(field,1,true) and missing==unknown,tostring(reason))
 end
 check()
 stack.ammo=10
 check("inserter at (1.5, 2.5) differs in its held item (ammo): original 7, copy 10",false)
 data.held_item.ammo=10
 check("The held item (ammo) of inserter at (1.5, 2.5) was not saved",false) -- a matching payload and destination still disagree with the original
 data.held_item.ammo=nil
 check("The held item (ammo) of inserter at (1.5, 2.5) is missing from the saved ship",true)
 local detail,unknown=flags.capture_source(arm,record,{})
 assert(detail and unknown)
 data.held_item.ammo=7
 stack.ammo=nil
 setmetatable(stack,{__index=function(_,k) if k=="ammo" then error("unavailable ammunition") end end})
 check("The held item of inserter at (1.5, 2.5) could not be read",true)
 assert(logged("unavailable ammunition"))
 detail,unknown=flags.capture_source(arm,record,{})
 assert(detail and unknown)
 stack.ammo=7
 for _,field in ipairs({"health","spoil_percent","quality","valid_for_read"}) do
  local saved=stack[field];stack[field]=nil;check("could not be read",true);stack[field]=saved
 end
 stack.valid_for_read=false
 check("differs in its held item: original firearm-magazine, copy none",false)
 stack.valid_for_read=true
 arm.position={x=2.5,y=2.5}
 check("inserter at (1.5, 2.5) stands elsewhere on the copy, or is another machine there",false)
 arm.position={x=1.5,y=2.5}
 readings.entity_9.hand=nil
 check("held item of inserter at (1.5, 2.5) is missing from the original's readings",true)
 print("PASS independent held stack, metadata, owner, unknown reads and transfer schema")
end
do
 local flags=loadmod('validators/entity-flags')
 local wall={valid=true,get_logistic_point=noop,get_upgrade_target=noop,to_be_deconstructed=noop,get_max_inventory_index=none,name='stone-wall',type='wall',position={x=4.5,y=-1.5},name_tag='original'}
 local record={entity_id=9,type=wall.type,name=wall.name,position=wall.position}
 local readings={}
 local detail,unknown=flags.capture_source(wall,record,readings)
 assert(detail:find('The name tag of stone-wall at (4.5, -1.5) was not saved',1,true) and unknown, 'source omitted a live name tag')
 record.name_tag=wall.name_tag
 assert(not flags.capture_source(wall,record,readings))
 local function check() return flags.check_destination({record},{[9]=wall},readings) end
 env.game.get_entity_by_tag=function(tag)assert(tag=='original') return wall end
 assert(not check())
 env.game.get_entity_by_tag=function()return {} end
 detail,unknown=check()
 assert(detail:find('The name tag original of stone-wall at (4.5, -1.5) already belongs to something else on this server',1,true) and not unknown, 'tag owned by another entity passed')
 env.game.get_entity_by_tag=function()error('lookup failed')end
 detail,unknown=check()
 assert(detail:find('could not be read',1,true) and logged('lookup failed') and unknown)
 env.game.get_entity_by_tag=nil
 record.name_tag=nil
 detail,unknown=check()
 assert(detail and unknown, 'tag omitted from payload passed')
 wall.name_tag=nil
 setmetatable(wall,{__index=function(_,key)if key=='name_tag'then error('read failed')end end})
 detail,unknown=flags.capture_source(wall,record,{})
 assert(detail:find('The name tag of stone-wall at (4.5, -1.5) could not be read',1,true) and logged('read failed') and unknown)
 record.name_tag='original'
 readings.entity_9.name_tag=nil
 detail,unknown=check()
 assert(detail and unknown, 'missing source name-tag evidence passed')
 print('PASS name tags require a source reading and the expected live owner')
end
do
 local flags=loadmod('validators/entity-flags')
 local filter={value={type='item',name='iron-plate',quality='normal',comparator='='},min=100,request_from='all'}
 local trash=true
 local section={is_manual=true,group='',multiplier=1,active=true,filters_count=1,get_slot=function()return filter end}
 local chest={valid=true,get_upgrade_target=noop,to_be_deconstructed=noop,get_max_inventory_index=none,type='logistic-container',name='requester-chest',position={x=0,y=7},
  get_logistic_point=function()return {{logistic_member_index=0,sections={section},trash_not_requested=trash}} end}
 -- The scanner leaves out a point it could not read, so the record alone proves nothing.
 local record={entity_id=5,type=chest.type,name=chest.name,position=chest.position}
 local readings={}
 assert(not flags.capture_source(chest,record,readings) and #readings.entity_5.requests==1)
 local function check() return flags.check_destination({record},{[5]=chest},readings) end
 assert(not check())
 filter.request_from=nil
 local detail,unknown=check()
 assert(detail:find('requester-chest at (0.0, 7.0) differs in its section 1 slot 1 source: original all, copy none',1,true) and not unknown,detail)
 filter.request_from='all'
 trash=false
 detail=check()
 assert(detail:find('requester-chest at (0.0, 7.0) differs in its setting to trash what is not requested: original yes, copy no',1,true),detail)
 trash=true
 record.logistic_sections={}
 readings.entity_5.requests=nil
 detail,unknown=check()
 assert(detail:find("requests of requester-chest at (0.0, 7.0) is missing from the original's readings",1,true) and unknown,'requests without a source reading passed')
 chest.get_logistic_point=function()error('lost point')end
 detail,unknown=flags.capture_source(chest,record,{})
 assert(detail:find('could not be read',1,true) and logged('requester%-chest at %(0%.0, 7%.0%) could not be read: .*lost point') and unknown,'failed source read passed')
 print('PASS hand-set requests are measured on every entity')
end
do
 local flags=loadmod('validators/entity-flags')
 for _,kind in ipairs({'lab','radar','roboport','locomotive','train-stop'}) do
  local machine={valid=true,get_logistic_point=noop,get_upgrade_target=noop,to_be_deconstructed=noop,get_max_inventory_index=none,prototype={lab_inputs={}},type=kind,name=kind,position={x=2,y=3},backer_name='Hellberg',energy=5}
  local record={entity_id=8,type=kind,name=kind,position={x=2,y=3},specific_data={energy=5,started_packs={}}}
  local detail,unknown=flags.capture_source(machine,record,{})
  assert(detail=='The name of '..kind..' at (2.0, 3.0) was not saved as it is on the original. Send the ship again.' and unknown,'a name left out of the export passed')
  record.backer_name=machine.backer_name
  local readings={}
  assert(not flags.capture_source(machine,record,readings) and readings.entity_8.backer_name=='Hellberg')
  local function check(text,expected)
   local detail,unknown=flags.check_destination({record},{[8]=machine},readings)
   if not text then assert(not detail,detail) return end
   assert(detail and detail:find(text,1,true) and unknown==expected,text..': '..tostring(detail))
  end
  check()
  machine.backer_name='MrMakeIt';check(kind..' at (2.0, 3.0) differs in its name: original Hellberg, copy MrMakeIt',false)
  machine.backer_name='';check('differs in its name: original Hellberg, copy none',false)
  machine.backer_name=nil;check('could not be read',true)
  machine.backer_name='Hellberg'
  record.backer_name='other';check('was not saved',false)
  record.backer_name=nil;check('missing from the saved ship',true)
  record.backer_name='Hellberg'
  readings.entity_8.backer_name=nil
  check("missing from the original's readings",true)
  machine.valid=false
  readings.entity_8.backer_name='Hellberg'
  check(kind..' at (2.0, 3.0) is missing from the copy',true)
  machine=setmetatable({valid=true,type=kind,name=kind,get_logistic_point=noop,get_upgrade_target=noop,to_be_deconstructed=noop,get_max_inventory_index=none},{__index=function(_,key)if key=='backer_name' then error('read failed') end end})
  detail,unknown=flags.capture_source(machine,record,{})
  assert(detail:find('could not be read',1,true) and logged('read failed') and unknown,'failed source read passed')
 end
 print('PASS labs, radars, roboports, locomotives and train stops keep their names or refuse the transfer')
end
do
 -- The game returns item filters as tables of names and a chunk filter as its prototype, which has no quality.
 local scanner=loadmod('export_scanners/connection-scanner')
 local chunk=setmetatable({name='metallic-asteroid-chunk'},{__index=function(_,key)error("LuaAsteroidChunkPrototype doesn't contain key "..key)end})
 local function saved(kind,slots)
  local rows={}
  for _,f in ipairs(scanner.extract_entity_filters({valid=true,type=kind,name=kind,filter_slot_count=#slots,get_filter=function(i)return slots[i] or nil end}))do
   rows[#rows+1]=string.format('%d:%s/%s/%s',f.index,f.name or 'any item',f.quality or 'any',f.comparator or 'any')
  end
  return table.concat(rows,' ')
 end
 for _,kind in ipairs({'inserter','loader','loader-1x1'})do
  assert(saved(kind,{{name='iron-plate'},false,{name='iron-plate',quality='rare',comparator='>'},'copper-plate',{quality='rare',comparator='='}})
   =='1:iron-plate/any/any 3:iron-plate/rare/> 4:copper-plate/normal/= 5:any item/rare/=',kind)
 end
 assert(saved('asteroid-collector',{chunk,false,chunk})=='1:metallic-asteroid-chunk/any/any 3:metallic-asteroid-chunk/any/any')
 assert(scanner.extract_infinity_filters({valid=true,type='infinity-container',infinity_container_filters={
  {name='iron-plate',quality='rare',count=5,mode='exactly',index=1}}})[1].quality=='rare','an infinity chest lost its quality')
 print('PASS an export saves each filter at its slot, with its quality and comparison')
end
do
 local flags=loadmod('validators/entity-flags')
 local function copy(t) if type(t)~='table' then return t end local c={} for k,v in pairs(t) do c[k]=copy(v) end return c end
 local function setup(entity,record)
  entity.valid,entity.get_logistic_point,entity.get_upgrade_target,entity.to_be_deconstructed,entity.get_max_inventory_index,entity.name=true,noop,noop,noop,none,entity.type
  record.entity_id,record.type,record.name,record.position=4,entity.type,entity.type,{x=8.5,y=-3}
  local readings={}
  local detail=flags.capture_source(entity,record,readings)
  assert(not detail,detail)
  local function check(text,expected)
   local detail,unknown=flags.check_destination({record},{[4]=entity},readings)
   if not text then assert(not detail,detail) return end
   assert(detail and detail:find(text,1,true) and unknown==expected,text..': '..tostring(detail))
  end
  check()
  return check,readings.entity_4
 end

 local platform,resident={name='Alpha',weight=60200,damaged_tiles={{position={x=4,y=-2},damage=19.999998092651367},{position={x=3,y=9},damage=7}}},{name='Beta'}
 local hub={type='space-platform-hub',surface={platform=platform},force={platforms={platform,resident}}}
 local record={}
 local check,reading=setup(hub,record)
 for _,name in ipairs({'Alpha #1','Beta',''}) do
  platform.name=name;check('space-platform-hub at (8.5, -3.0) differs in its platform name: original Alpha, copy '..(name=='' and 'none' or name),false)
 end
 resident.name='Alpha'
 platform.name='Alpha #12';check()
 for _,name in ipairs({'Alpha two','Alpha #','Alpha #1x','Alpha#1'}) do
  platform.name=name;check('original Alpha, copy '..name,false)
 end
 local floor=platform.damaged_tiles
 platform.name='Alpha';platform.damaged_tiles={floor[2],floor[1]};check()
 platform.damaged_tiles={floor[1]}
 check('space-platform-hub at (8.5, -3.0) differs in its floor damage: original 3,9:7 4,-2:19.9999981, copy 4,-2:19.9999981',false)
 platform.damaged_tiles=nil;check('of space-platform-hub at (8.5, -3.0) could not be read',true)
 platform.damaged_tiles=floor
 platform.weight=60000;check('space-platform-hub at (8.5, -3.0) differs in its floor weight: original 60200, copy 60000',false)
 platform.weight=60200
 platform.name=nil;check('could not be read',true)
 reading.platform.name='';platform.name='Imported Platform #1';check('original none, copy Imported Platform #1',false)
 platform.name='';check()
 reading.platform.name='A.*%d';platform.name='Abc1 #1';resident.name='A.*%d';check('differs',false)
 reading.platform=nil;platform.name='Alpha';check("missing from the original's readings",true)

 local wall={type='wall',health=123.45600128173828,max_health=350,prototype={}}
 check=setup(wall,{health=wall.health})
 wall.health=350;check('wall at (8.5, -3.0) differs in its health: original 123.456001, copy 350',false)
 wall.health=100;check('original 123.456001, copy 100',false)
 wall.prototype.healing_per_tick=0.01;check('copy 100',false);wall.health=200;check()
 wall.health=nil;check('The health of wall at (8.5, -3.0) could not be read',true)
 wall={type='wall',health=350,max_health=350,prototype={}}
 check,reading=setup(wall,{health=350})
 assert(reading==nil,'an undamaged machine was recorded')
 wall.health=349;check("The health of wall at (8.5, -3.0) is missing from the original's readings",true)

 local ship,other={},{}
 local function target(x,surface) return {name='chest',position={x=x,y=1.5},surface=surface or ship} end
 local belt={type='linked-belt',surface=ship,linked_belt_neighbour=target(3)}
 check=setup(belt,{})
 belt.linked_belt_neighbour=target(4);check('linked-belt at (8.5, -3.0) differs in its linked belt: original chest 3.00 1.50, copy chest 4.00 1.50',false)
 belt.linked_belt_neighbour=nil;check('copy none',false)
 belt.linked_belt_neighbour=target(3,other);check('copy none',false)
 check=setup(belt,{});belt.linked_belt_neighbour=nil;check() -- a link that leaves the ship belongs to its mod
 local proxy={type='proxy-container',surface=ship,proxy_target_entity=target(3),proxy_target_inventory=1}
 check=setup(proxy,{})
 proxy.proxy_target_inventory=2;check('proxy-container at (8.5, -3.0) differs in its target inventory: original 1, copy 2',false)
 proxy.proxy_target_entity=nil;check('proxy-container at (8.5, -3.0) differs in its target: original chest 3.00 1.50, copy none',false)
 check=setup(proxy,{});proxy.proxy_target_inventory=0;check('differs in its target inventory: original 2, copy 0',false)

 local function prototype(name) return {name=name} end
 local burner={currently_burning={name=prototype('coal'),quality=prototype('normal')},remaining_burning_fuel=483440.5,heat=640}
 local boiler={type='boiler',burner=burner}
 record={specific_data={burner={currently_burning={name='coal',quality='normal'},remaining_burning_fuel=483440.5,heat=640}}}
 check,reading=setup(boiler,record)
 burner.remaining_burning_fuel=469440.5;check('boiler at (8.5, -3.0) differs in its remaining fuel: original 483440.5, copy 469440.5',false)
 burner.remaining_burning_fuel=nil;check('could not be read',true)
 burner.remaining_burning_fuel=483440.5;burner.heat=0;check('boiler at (8.5, -3.0) differs in its stored heat: original 640, copy 0',false)
 burner.heat=640;burner.currently_burning.quality=prototype('rare');check('differs in its burning fuel: original coal/normal, copy coal/rare',false)
 burner.currently_burning=nil;check('differs in its burning fuel: original coal/normal, copy none',false)
 burner.currently_burning={name=prototype('coal'),quality=prototype('normal')}
 record.specific_data.burner.heat=nil;check('missing from the saved ship',true)
 record.specific_data.burner.heat=1;check('The stored heat of boiler at (8.5, -3.0) was not saved',false)
 record.specific_data.burner=nil;check('missing from the saved ship',true)
 record.specific_data.burner={currently_burning={name='coal',quality='normal'},remaining_burning_fuel=483440.5,heat=640}
 reading.burner=nil;check("missing from the original's readings",true)
 burner.currently_burning=nil;burner.remaining_burning_fuel=0;record.specific_data.burner={remaining_burning_fuel=0,heat=640}
 check=setup(boiler,record)
 burner.currently_burning={name=prototype('wood'),quality=prototype('normal')};check('differs in its burning fuel: original none, copy wood/normal',false)
 boiler.valid=false;check('boiler at (8.5, -3.0) is missing from the copy',true)
 -- The lock stopped the beacons, which cut the heat. The heat from before it counts.
 local hot={heat=1778,remaining_burning_fuel=0}
 local lock_heat={before=46000,locked=1778}
 local chamber={valid=true,get_logistic_point=noop,get_upgrade_target=noop,to_be_deconstructed=noop,get_max_inventory_index=none,type='assembling-machine',name='biochamber',unit_number=9,burner=hot,crafting_progress=0,bonus_progress=0}
 local saved={entity_id=9,type=chamber.type,name=chamber.name,position={x=11.5,y=0.5},
  specific_data={burner={remaining_burning_fuel=0,heat=46000},crafting_progress='0x0p+0',bonus_progress='0x0p+0'}}
 local taken={}
 assert(not flags.capture_source(chamber,saved,taken,lock_heat) and taken.entity_9.burner.heat==46000)
 hot.heat=46000;assert(not flags.check_destination({saved},{[9]=chamber},taken))
 hot.heat=8889;assert(flags.check_destination({saved},{[9]=chamber},taken):find('biochamber at (11.5, 0.5) differs in its stored heat: original 46000, copy 8889',1,true))
 for _,heat in ipairs({0,1777,1779,46000})do
  hot.heat=heat;local detail,unknown=flags.capture_source(chamber,saved,{},lock_heat)
  assert(detail:find('of biochamber at (11.5, 0.5) could not be read',1,true) and logged('heat changed on the locked platform') and unknown,heat)
 end
 print('PASS platform names, floors, damage, links and burners match the original or refuse the transfer')
end
do
 local flags=loadmod('validators/entity-flags')
 local handlers=loadmod('export_scanners/entity-handlers')
 local function plan(name,stack,count) return {id={name=name,quality='rare'},items={in_inventory={{inventory=4,stack=stack,count=count}}}} end
 local function order()
  return {valid=true,get_logistic_point=noop,get_upgrade_target=noop,to_be_deconstructed=noop,get_max_inventory_index=none,type='item-request-proxy',name='item-request-proxy',
   proxy_target={valid=true,name='assembling-machine-3',position={x=1.5,y=2.5}},
   insert_plan={plan('speed-module-2',0,1),plan('speed-module-2',1,1)},removal_plan={plan('speed-module',0,1)}}
 end
 local original=order()
 local record={entity_id=3,type=original.type,name=original.name,specific_data=handlers['item-request-proxy'](original)}
 local readings={}
 assert(not flags.capture_source(original,record,readings))
 local function check(live,text)
  local detail,unknown=flags.check_destination({record},{[3]=live},readings)
  assert(text and detail and detail:find(text,1,true) or not text and not detail,detail or 'a changed order was approved')
  return unknown
 end
 local copy=order()
 copy.insert_plan[1],copy.insert_plan[2]=copy.insert_plan[2],copy.insert_plan[1]
 check(copy)
 copy.removal_plan={};check(copy,'differs in its items to take out: original speed-module/rare 4:0 x1, copy none')
 copy=order();copy.insert_plan[2]=nil;check(copy,'differs in its items to put in')
 copy=order();copy.insert_plan[1].items.in_inventory[1].count=2;check(copy,'differs in its items to put in')
 copy=order();copy.proxy_target.position.x=4.5;check(copy,'item order for assembling-machine-3 at (1.5, 2.5) differs in its target: original assembling-machine-3 1.50 2.50, copy assembling-machine-3 4.50 2.50')
 assert(check(nil,'item order for assembling-machine-3 at (1.5, 2.5) is missing from the copy')==true)
 record.specific_data.removal_plan=nil
 assert(flags.capture_source(original,record,{}):find('was not saved',1,true),'a half the payload lacks was approved')
 print('PASS an item order keeps its machine and what goes in and out, or refuses the transfer')
end
do
 local flags=loadmod('validators/entity-flags')
 local utils=loadmod('utils/game-utils')
 local function belt()
  local e={valid=true,get_logistic_point=noop,type='transport-belt',name='transport-belt',calls={}}
  e.get_max_inventory_index=none
  e.get_upgrade_target=function()if e.target then return {name=e.target.name},{name=e.target.quality} end end
  e.to_be_deconstructed=function()return e.removal==true end
  e.order_upgrade=function(order)e.calls[#e.calls+1]=order.force;e.target=order.target end
  e.order_deconstruction=function(force)e.calls[#e.calls+1]=force;e.removal=true end
  return e
 end
 assert(utils.read_orders(belt())==nil)
 for _,case in ipairs({{target={name='fast-transport-belt',quality='rare'},lost='differs in its upgrade order: original fast-transport-belt/rare, copy none'},{removal=true,lost='differs in its removal order: original yes, copy no'}}) do
  local original,copy=belt(),belt()
  original.target,original.removal=case.target,case.removal
  local record={entity_id=2,type=original.type,name=original.name,orders=utils.read_orders(original)}
  local readings={}
  assert(not flags.capture_source(original,record,readings))
  assert(flags.check_destination({record},{[2]=copy},readings):find(case.lost,1,true),'a lost order was approved')
  utils.write_orders(copy,record.orders,'ours');utils.write_orders(copy,{removal=record.orders.removal},'ours')
  assert(#copy.calls==1 and copy.calls[1]=='ours' and not flags.check_destination({record},{[2]=copy},readings))
  record.orders=nil
  assert(flags.capture_source(original,record,{}):find('was not saved',1,true),'an order the payload lacks was approved')
  readings={};assert(not flags.capture_source(belt(),record,readings))
  assert(not flags.check_destination({record},{[2]=belt()},readings))
  assert(flags.check_destination({record},{[2]=original},readings),'an order the original never had was approved')
 end
 print('PASS an order to upgrade or remove a machine arrives, or refuses the transfer')
end
do
 local flags=loadmod('validators/entity-flags')
 local utils=loadmod('utils/game-utils')
 local left={red={durability=0.375,quality={name='rare'}},green={durability=0}}
 local lab={valid=true,get_logistic_point=noop,get_upgrade_target=noop,to_be_deconstructed=noop,get_max_inventory_index=none,type='lab',name='lab',
  prototype={lab_inputs={'red','green'}},get_stored_durability=function(name)return left[name] end}
 local record={entity_id=2,type='lab',name='lab',position={x=33.5,y=14.5},specific_data={started_packs=utils.read_started_packs(lab)}}
 assert(#record.specific_data.started_packs==1 and record.specific_data.started_packs[1].quality=='rare')
 local readings={}
 assert(not flags.capture_source(lab,record,readings) and not flags.check_destination({record},{[2]=lab},readings))
 left.red.durability=59/60
 record.specific_data.started_packs=utils.read_started_packs(lab)
 -- The game reads some decimal texts back as another number, whatever their length.
 assert(record.specific_data.started_packs[1].durability==string.format('%a',59/60),'a fraction travelled as a text that the game may read as another number')
 readings={};assert(not flags.capture_source(lab,record,readings) and not flags.check_destination({record},{[2]=lab},readings))
 left.red.durability=0.375
 record.specific_data.started_packs=utils.read_started_packs(lab)
 readings={};assert(not flags.capture_source(lab,record,readings))
 for _,lost in ipairs({{durability=0},{durability=0.375,quality={name='normal'}},{durability=0.37,quality={name='rare'}}}) do
  left.red=lost
  assert(flags.check_destination({record},{[2]=lab},readings):find('lab at (33.5, 14.5) differs in its started science packs: original red/rare:0.375, copy',1,true))
 end
 record.specific_data.started_packs=nil
 local _,unknown=flags.capture_source(lab,record,{})
 assert(unknown,'a lab whose started packs could not be saved was approved')
 print('PASS a science pack a lab has started keeps what is left of it, or refuses the transfer')
end
do
 local flags=loadmod('validators/entity-flags')
 local utils=loadmod('utils/game-utils')
 for _,kind in ipairs({'assembling-machine','rocket-silo'}) do
  local function machine(progress,bonus)
   return {valid=true,get_logistic_point=noop,get_upgrade_target=noop,to_be_deconstructed=noop,get_max_inventory_index=none,type=kind,name='maker',
    crafting_progress=progress,bonus_progress=bonus}
  end
  -- A fraction the game's own JSON changes, and one that %.17g changes.
  local original=machine(59/60,0.1+0.2)
  local record={entity_id=2,type=kind,name='maker',position={x=33.5,y=14.5},specific_data=utils.read_craft(original)}
  assert(type(record.specific_data.crafting_progress)=='string','a fraction the game would round travelled as a number')
  local readings={}
  assert(not flags.capture_source(original,record,readings))
  local function check(copy) return flags.check_destination({record},{[2]=copy},readings) end
  assert(not check(machine(59/60,0.1+0.2)),'a healthy craft was refused')
  local detail,unknown=check(machine(0,0.1+0.2))
  assert(detail:find('maker at (33.5, 14.5) differs in its craft progress: original 0.98333333333333328, copy 0',1,true) and not unknown,detail)
  assert(check(machine(59/60,0)):find('differs in its productivity bonus: original 0.30000000000000004, copy 0',1,true))
  assert(check(machine(59/60,0.3)),'a bonus that differs in its last digit was approved')
  detail,unknown=check(machine(nil,0))
  assert(detail:find('could not be read',1,true) and unknown,'an unread craft was approved')
  readings.entity_2.craft.bonus_progress=nil
  detail,unknown=check(machine(59/60,0.1+0.2))
  assert(detail:find("The productivity bonus of maker at (33.5, 14.5) is missing from the original's readings",1,true) and unknown,detail)
  readings.entity_2.craft=nil
  detail,unknown=check(machine(59/60,0.1+0.2))
  assert(detail and unknown,'a craft nobody measured on the original was approved')
  for _,saved in ipairs({{},{crafting_progress=59/60,bonus_progress=0.3},{crafting_progress=record.specific_data.crafting_progress}}) do
   record.specific_data=saved
   assert(flags.capture_source(original,record,{}):find('was not saved',1,true),'a craft the saved ship lacks was approved')
  end
  -- An idle machine has a reading too.
  record.specific_data=utils.read_craft(machine(0,0))
  readings={};assert(not flags.capture_source(machine(0,0),record,readings) and not check(machine(0,0)))
  assert(check(machine(0.5,0)),'a craft the original never had was approved')
  -- Measured: a running machine can read a bonus a hair below zero, and the game refuses to write that.
  original=machine(0.5,-2.54e-13)
  record.specific_data=utils.read_craft(original)
  assert(tonumber(record.specific_data.bonus_progress)==0)
  readings={};assert(not flags.capture_source(original,record,readings) and not check(machine(0.5,0)) and not check(machine(0.5,-0.0)),
   'a healthy ship was refused for a bonus just below zero')
 end
 local furnace={valid=true,get_logistic_point=noop,get_upgrade_target=noop,to_be_deconstructed=noop,get_max_inventory_index=none,type='furnace',name='furnace',crafting_progress=0.5,bonus_progress=0.5}
 local readings={}
 assert(not flags.capture_source(furnace,{entity_id=2,type='furnace',name='furnace',specific_data={crafting_progress=0.5}},readings) and not next(readings),
  'a furnace starts its craft again after the release, so its progress cannot be compared')
 print('PASS a running craft and its bonus arrive exactly, or refuse the transfer')
end
do
 local flags=loadmod('validators/entity-flags')
 local store={valid=true,get_logistic_point=noop,get_upgrade_target=noop,to_be_deconstructed=noop,get_max_inventory_index=none,type='accumulator',name='accumulator',energy=3998050.0000001662}
 local record={entity_id=6,type=store.type,name=store.name,position={x=10,y=12},specific_data={energy=store.energy}}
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
  check('accumulator at (10.0, 12.0) differs in its stored energy: original 3998050.00000016',false)
 end
 store.energy=readings.entity_6.energy
 record.specific_data.energy=1
 check('was not saved',false)
 record.specific_data.energy=nil
 check('missing from the saved ship',true)
 record.specific_data.energy=store.energy
 readings.entity_6.energy=nil
 check("missing from the original's readings",true)
 store.energy=nil
 check('could not be read',true)
 local detail,unknown=flags.capture_source(store,record,{})
 assert(detail:find('The stored energy of accumulator at (10.0, 12.0) could not be read',1,true) and unknown,'failed source read passed')
 store.valid=false
 check('missing from the copy',true)
 -- An empty store is a reading, not a missing one.
 local empty={valid=true,get_logistic_point=noop,get_upgrade_target=noop,to_be_deconstructed=noop,get_max_inventory_index=none,type='roboport',name='roboport',energy=0}
 readings={}
 assert(not flags.capture_source(empty,{entity_id=7,type='roboport',name='roboport',specific_data={energy=0}},readings))
 assert(readings.entity_7.energy==0)
 print('PASS stored energy must match its source reading exactly, and an unread charge is unknown')
end
do
 local requests = loadmod('core/construction-requests')
 local compat = dofile(root..'utils/version-compat.lua')
 local function accepts(version,readings,platform,unread)
  local payload={schema_version=version,verification={entity_flags=readings,settings=not unread and {} or nil},platform=platform}
  return compat.check_payload_schema(payload,true) and 'transfer' or compat.check_payload_schema(payload) and 'file' or 'neither'
 end
 local current,measured=compat.PAYLOAD_SCHEMA_VERSION,{construction_requests={}}
 assert(accepts(current,{},measured)=='transfer' and accepts(current,nil,measured)=='file' and accepts(current,{},{})=='file')
 assert(accepts(current,{},measured,true)=='file','a ship without a reading of its settings may be deleted')
 for _,older in ipairs({'2.0.0','3.0.0','3.1.0','3.2.0'}) do
  assert(accepts(older,{},measured)=='file','an older export can be imported but cannot authorize source deletion')
 end
 assert(accepts('2.15.0',{},measured)=='neither' and accepts(nil,{},measured)=='neither')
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
 local asking=slot('rare') asking.min=1
 section.get_slot=function()return asking end
 assert(not requests.check(job),'a part that a removal will supply blocked the transfer')
 section.filters_count=2
 section.get_slot=function(i)return i==1 and asking or slot('normal') end
 assert(requests.check(job):find('Unexpected zero'),'a zero the original never had was approved')
 section.filters_count=1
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
 -- Its own requests are listed anew, unless that would drop a zero the original had.
 local writes={}
 job.target_platform.hub=setmetatable({},{__newindex=function(_,key,value)writes[#writes+1]=key..'='..tostring(value)end})
 requests.relist(job)
 assert(table.concat(writes,' ')=='request_missing_construction_materials=false request_missing_construction_materials=true',table.concat(writes,' '))
 job.platform_data.platform.construction_requests=source
 requests.relist(job)
 assert(#writes==2,'an original zero request was dropped')
 job.target_platform.hub=hub
 job.platform_data.platform.construction_requests=nil
 detail,unknown=requests.check(job)
 assert(detail and unknown,'missing source reading accepted as empty')
 env.defines = definesBefore
 print('PASS automatic zero requests distinguish quality, failed reads and measured empty sets')
end
local function deep(t) if type(t)~='table' then return t end local c={} for k,v in pairs(t) do c[k]=deep(v) end return c end
-- One ghost whose blueprint is the given record. A paste writes the pasted record back.
local function blueprints(ghost,record)
 local state={record=record,inventories=0}
 ghost.bounding_box,ghost.force={},'player'
 ghost.surface=ghost.surface or {ignore_surface_conditions=false,find_entities_filtered=function()return {} end}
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
    pasted.entity_number,pasted.position=nil,nil
    state.record=pasted
    return {ghost,state.floor}
   end}}
 end
 return state
end
do
 local flags=loadmod('validators/entity-flags')
 local settings=loadmod('utils/ghost-settings')
 local definesBefore=env.defines
 local function original()return {name='assembling-machine-3',recipe='electronic-circuit',recipe_quality='rare',
  control_behavior={circuit_enabled=true,circuit_condition={constant=1/3,comparator='>'}}}end
 local ghost={valid=true,get_logistic_point=noop,get_upgrade_target=noop,to_be_deconstructed=noop,get_max_inventory_index=none,type='entity-ghost',name='entity-ghost',ghost_name='assembling-machine-3',ghost_type='inserter',position={x=9.5,y=7.5},
  item_requests={},insert_plan={},pickup_from_left_lane=false,pickup_from_right_lane=true}
 local state=blueprints(ghost,original())
 local saved=settings.read(ghost)
 assert(saved.blueprint.entity_number==nil and saved.blueprint.position==nil and saved.blueprint.wires==nil and state.inventories==0)
 assert(saved.pickup_from_left_lane==false)
 state.offset=2;assert(settings.read(ghost).blueprint.recipe=='electronic-circuit') -- a shape that does not cover its own position
 state.offset=9;local ok,failure=pcall(settings.read,ghost)
 assert(not ok and failure:find('no blueprint entry was found for this ghost',1,true))
 state.offset=nil
 local record={entity_id=8,type='entity-ghost',name='entity-ghost',position=ghost.position,specific_data={ghost_name=ghost.ghost_name,insert_plan={},ghost_settings=deep(saved)}}
 local readings={}
 assert(not flags.capture_source(ghost,record,readings) and not flags.check_destination({record},{[8]=ghost},readings))
 ghost.pickup_from_left_lane=true
 local detail,unknown=flags.check_destination({record},{[8]=ghost},readings)
 assert(detail:find('planned assembling-machine-3 at (9.5, 7.5) differs in its pickup from the left lane: original no, copy yes',1,true) and not unknown,detail)
 ghost.pickup_from_left_lane=nil
 detail,unknown=flags.check_destination({record},{[8]=ghost},readings)
 assert(detail and unknown,'an unread lane was approved')
 ghost.pickup_from_left_lane=false

 -- The copy starts bare.
 local copy={valid=true,get_logistic_point=noop,get_upgrade_target=noop,to_be_deconstructed=noop,get_max_inventory_index=none,type='entity-ghost',name='entity-ghost',ghost_name=ghost.ghost_name,ghost_type='inserter',position=ghost.position,item_requests={},insert_plan={},
  pickup_from_left_lane=true,pickup_from_right_lane=true,controls=0,filters={}}
 copy.get_or_create_control_behavior=function()copy.controls=copy.controls+1 end
 copy.set_filter=function(i,name)copy.filters[i]=name end
 state=blueprints(copy,{name=ghost.ghost_name})
 state.floor={valid=true,destroy=function()state.swept=true end}
 settings.write(copy,record.specific_data.ghost_settings)
 local wanted,arrived=settings.texts(saved),settings.texts(settings.read(copy))
 for _,pair in ipairs({{wanted,arrived},{arrived,wanted}})do for field,value in pairs(pair[1])do assert(pair[2][field]==value,field)end end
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
 print('PASS each ghost gets every setting of its blueprint, and its lanes')
end
do
 local flags=loadmod('validators/entity-flags')
 local a={name="speed-module",quality="normal",count=1}
 local b={name="efficiency-module",quality="uncommon",count=1}
 local ghost={valid=true,get_logistic_point=noop,get_upgrade_target=noop,to_be_deconstructed=noop,get_max_inventory_index=none,type="entity-ghost",name="entity-ghost",ghost_name="assembling-machine-3",position={x=9.5,y=7.5},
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
local entity={valid=true,get_logistic_point=noop,get_upgrade_target=noop,to_be_deconstructed=noop,get_max_inventory_index=none,name='steel-chest',type='container',unit_number=1,position={x=0,y=0},fluids_count=0}
env.defines={inventory={chest=1}}
local inventory={{valid_for_read=true,prototype={type='item'},name='iron-plate',count=10,quality={name='normal'}}}
inventory.get_contents=function()return {{name='iron-plate',count=inventory[1].count,quality='normal'}}end
inventory.valid=true;inventory.supports_bar=noop;inventory.is_empty=function()return false end
entity.get_max_inventory_index=function()return 1 end
entity.get_inventory=function()return inventory end
entity.get_inventory_name=function()return 'chest' end
local surface={valid=true,find_entities_filtered=function(filter)if filter.type=='item-entity'then return {}end return {entity}end}
local function gate(expected)return validation.validate_import(surface,{item_counts=expected,fluid_counts={}})end
-- Control: source code's actual scanner/counter sees inventory quantities.
assert(counter.count_entity_items(entity)['iron-plate']==10)
assert(gate({['iron-plate']=10})==true)
-- Required engine read errors must remain unavailable, even with empty expectations.
entity.get_max_inventory_index=function()error('injected engine read failure')end
logs={};local ok,r=gate({});assert(not ok and r.measurementAvailable==false and r.actualItemCounts==nil and #logs>0)
assert(r.mismatchDetails:find('The inventories of steel-chest at (0.0, 0.0) could not be read',1,true) and logged('injected engine read failure'),r.mismatchDetails)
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
 local chest={valid=true,get_logistic_point=noop,get_upgrade_target=noop,to_be_deconstructed=noop,get_max_inventory_index=none,type="container",name="steel-chest",position={x=6,y=-4},get_inventory=function()return inv end}
 local items={}
 for i,stack in ipairs(inv) do items[i]={slot=i,name=stack.name,count=1,quality="rare",ammo=stack.ammo} end
 local rec={entity_id=12,type=chest.type,name=chest.name,position=chest.position,specific_data={inventories={{items=items}}}}
 local readings={}
 assert(not flags.capture_source(chest,rec,readings))
 local function check() return flags.check_destination({rec},{[12]=chest},readings) end
 assert(not check())
 inv[1].ammo,inv[2].ammo=3,7
 assert(check():find("steel%-chest at %(6%.0, %-4%.0%) differs in its magazine in slot %d %(rounds%): original %d, copy %d"),"equal totals hid swapped rounds")
 inv[1].ammo,inv[2].ammo=7,3
 items[1].ammo=3
 assert(check() and flags.capture_source(chest,rec,{}),"payload change escaped comparison")
 items[1].ammo=7
 inv[1].ammo=nil
 local detail,unknown=check()
 assert(detail and unknown,"unknown rounds cannot pass")
end
do
 local flags=loadmod("validators/entity-flags")
 local loose={valid=true,get_logistic_point=noop,get_upgrade_target=noop,to_be_deconstructed=noop,get_max_inventory_index=none,type="item-entity",name="item-on-ground"}
 assert(not flags.capture_source(loose,{entity_id=13,type="item-on-ground",name="steel-chest"},{}),"a steel chest lying on the floor was read as a placed one")
 -- The game's own bar: one more than the slots when there is none.
 local bar=3
 local slots={valid=true,supports_bar=function()return true end,get_bar=function()return bar end,is_empty=function()return true end}
 slots[1],slots[2]={valid_for_read=false},{valid_for_read=false}
 local box={valid=true,get_logistic_point=noop,get_upgrade_target=noop,to_be_deconstructed=noop,type="container",name="iron-chest",
  get_max_inventory_index=function()return 1 end,get_inventory=function()return slots end,get_inventory_name=function()return "chest" end}
 assert(#scanner.extract_all_inventories(box)==0,"an empty inventory without a limit was saved")
 local open_record={entity_id=14,type=box.type,name=box.name,specific_data={inventories={}}}
 local open_readings={}
 local detail=flags.capture_source(box,open_record,open_readings) or flags.check_destination({open_record},{[14]=box},open_readings)
 assert(not detail,detail)
 bar=2
 assert(flags.check_destination({open_record},{[14]=box},open_readings),"a limit the original never had was approved")
 local saved=scanner.extract_all_inventories(box)
 assert(#saved==1 and saved[1].bar==2 and saved[1].type=="chest" and #saved[1].items==0,"the limit of an empty inventory was dropped")
 local record,readings={entity_id=14,type=box.type,name=box.name,specific_data={inventories=saved}},{}
 assert(not flags.capture_source(box,record,readings) and not flags.check_destination({record},{[14]=box},readings))
 bar=3
 assert(flags.check_destination({record},{[14]=box},readings),"a lost limit was approved")
 bar,record.specific_data.inventories=2,{}
 assert(flags.capture_source(box,record,{}),"a limit the payload lacks was approved")
 -- It shows another inventory, here a locked hub's closed one, which the copy's hub does not have.
 box.type,record.type,record.specific_data.inventories,box.proxy_target_inventory="proxy-container","proxy-container",saved,0
 readings={}
 assert(not flags.capture_source(box,record,readings))
 bar=3
 detail=flags.check_destination({record},{[14]=box},readings)
 assert(not detail,detail)
 print("PASS an inventory keeps its limit, or refuses the transfer, and a chest on the floor is only an item")
end
do
 -- An import and a lock can both stop them, and end in either order.
 local points={{enabled=true},{enabled=true}}
 local hub={get_logistic_point=function()return points end}
 assert(gu.stop_hub_deliveries(hub) and gu.stop_hub_deliveries(hub) and not points[1].enabled and not points[2].enabled)
 gu.restart_hub_deliveries(hub)
 assert(points[1].enabled and points[2].enabled,"a hub stopped twice stayed without deliveries")
end
local original=scanner.extract_all_inventories
scanner.extract_all_inventories=function()return {}end
local data={entity_id=1,name=entity.name,type=entity.type,position=entity.position,specific_data={inventories=scanner.extract_all_inventories(entity)}}
local acc=accumulator.new({segments={}});accumulator.record(acc,entity,data)
assert(not accumulator.verdict(acc).ok and accumulator.verdict(acc).flagError:find('The cargo of steel-chest at (0.0, 0.0) was not saved',1,true))
assert(not gate(verification.count_all_items({data})))
print('PASS injected shared extractor omission: 10 physical items, source and destination both reject')
scanner.extract_all_inventories=original
-- Physical count read failure in accumulator, with empty serialized record.
entity.get_max_inventory_index=function()error('injected engine read failure')end
acc=accumulator.new({segments={}});accumulator.record(acc,entity,data);assert(not accumulator.verdict(acc).ok)
assert(accumulator.verdict(acc).flagError:find('of steel-chest at (0.0, 0.0) could not be read',1,true),accumulator.verdict(acc).flagError)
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
-- Stop at the first step after a passed or failed verdict, to exclude activation and other mocked boundaries.
local stub=setmetatable({},{__index=function()return noop end})
cache['utils/platform-schedule']=setmetatable({},{__index=stub})
for _,name in ipairs({'import_phases/entity_state_restoration','import_phases/belt_restoration','import_phases/belt_batches','import_phases/active_state_restoration','import_phases/circuit_memory','import_phases/platform_hub_mapping','utils/debug-export','export_scanners/entity-scanner','core/gateway','utils/phase-recorder','utils/transaction-history','core/job-results'})do cache[name]=stub end
cache['import_phases/active_state_restoration']=setmetatable({with_full_room=function(_,fill)return fill()end},{__index=stub})
cache['core/deserializer']={new_item_state_session=function()return {applied=0,declined=0,failed=0}end,release_item_state_session=noop}
local fluid_result={count=0}
cache['import_phases/fluid_restoration']={restore=function()return fluid_result end}
cache['validators/ship-settings']={read=noop,differences=function()return {}end}
local completion=loadmod('core/import-completion')
local captured
local validate=validation.validate_import
validation.validate_import=function(...)local ok,result=validate(...);captured=result;return ok,result end
local boundary
local function stop(passed)boundary=passed;error('REVIEW_BOUNDARY')end
loadmod('core/import-reporting').capture_destination=function()stop(true)end
cache['utils/operation-timing'].start=function(_,stage)if stage=='failure_diagnostics'then stop(false)end end
local function run(label,items,fluids,fel,iol,rejected,expected_success)
 inventory[1].count=5
 entity.fluids_count=0
 if fluids then
  entity.fluids_count=1;entity.has_fluid_segment=function()return false end
  entity.get_fluid=function()return {name='water',temperature=15,amount=5}end
 end
 fluid_result={count=0,write_rejected=rejected}
 local job={job_id='probe',transfer_id='review',started_tick=90,metrics={},entity_map={},entities_to_create={},platform_name='review',total_entities=1,target_surface=surface,imported_schedule={current=2},platform_data={verification={item_counts=items or {['iron-plate']=5},fluid_counts=fluids or {}}},failed_entity_losses=fel,first_loss=fel and 'lab at (1.5, 2.5)',inventory_overflow_losses=iol}
 job.platform_data.platform={construction_requests={enabled=false,size=0,zeros={}}}
 job.target_platform={valid=true,hub={request_missing_construction_materials=false,get_requester_point=function()return {sections={}}end}}
 captured,boundary=nil,nil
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
 assert(captured and captured.success==expected_success and boundary==expected_success,label)
 assert(not fel or captured.mismatchDetails:find('lab at (1.5, 2.5) could not be placed on the copy',1,true),captured.mismatchDetails)
 print('PASS '..label..': success='..tostring(captured.success)..' expectedItems='..captured.totalExpectedItems..' actualItems='..captured.totalActualItems..' expectedFluids='..captured.totalExpectedFluids..' actualFluids='..captured.totalActualFluids)
end
run('unadjusted item shortage rejects',{['iron-plate']=10},nil,nil,nil,nil,false)
run('failed entity loss rejected',{['iron-plate']=10},nil,{entity_count=1,items={['iron-plate']=5},total_items=5},nil,nil,false)
run('inventory overflow rejected',{['iron-plate']=10},nil,nil,{items={['iron-plate']=5},total=5},nil,false)
run('dump slot surplus is left out of the expected totals',{['iron-plate']=10},nil,nil,{items={['iron-plate']=5},total=5,dump_items={['iron-plate']=5},entities={}},nil,true)
run('dump slot surplus does not cover another shortage',{['iron-plate']=12},nil,nil,{items={['iron-plate']=5},total=5,dump_items={['iron-plate']=5},entities={}},nil,false)
run('unadjusted fluid shortage rejects',nil,{['water@15.0C']=10},nil,nil,nil,false)
run('rejected fluid write rejected',nil,{['water@15.0C']=10},nil,nil,{water=5},false)
run('failed empty entity rejects',nil,nil,{entity_count=1,items={},total_items=0},nil,nil,false)
cache['utils/platform-schedule'].check=function(platform,expected)
 assert(platform.valid and expected.current==2,'the schedule was not compared with what the import meant to write')
 return 'The flight schedule of the copy differs',true
end
run('a schedule that did not arrive rejects',nil,nil,nil,nil,nil,false)
assert(captured.mismatchDetails=='The flight schedule of the copy differs' and captured.measurementAvailable==false)
print('All cargo-integrity regressions passed; no live state was changed.')

