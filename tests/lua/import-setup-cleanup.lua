local root = "docker/seed-data/external_plugins/surface_export/module/"
local function noop() end
local function fixture(fault, deletion, real_gateway)
    local platforms, created, deletes, unlocked = {}, 0, 0, {nauvis = true}
    local force = {valid = true, name = "player", platforms = platforms,
        is_space_location_unlocked = function(name) return unlocked[name] == true end,
        get_surface_hidden = function() return false end, set_surface_hidden = noop}
    local modules, platform = {}, nil
    local stub = setmetatable({}, {__index = function() return noop end})
    local env = setmetatable({storage = {async_jobs = {}, async_job_results = {}, async_job_id_counter = 0},
        log = noop, game = {tick = 10, print = noop, forces = {player = force}, connected_players = {}},
        defines = {inventory = {hub_main = 1},events=setmetatable({}, {__index=function(_, key) return key end})}}, {__index = _G})
    force.create_space_platform = function(options)
        created = created + 1
        local hub = {valid = true, unit_number = created + 100, name = "space-platform-hub", type = "space-platform-hub", position = {x=0,y=0},
            get_inventory = function() return {clear = noop} end}
        local surface = {valid = true, index = created + 20, find_entities_filtered = function() return {hub} end,
            find_tiles_filtered = function() return {{name = "space-platform-foundation", position = {x = -5, y = -5}}} end,
            set_tiles = function(tiles) platform.cleared = tiles end}
        platform = {valid = true, index = created, name = options.name, force = force,
            hub = hub, hidden = false, paused = false, apply_starter_pack = function()
                if fault == "before_surface" then error("injected failure before surface creation") end
                platform.surface = surface
                env.storage.source_recovery_surface_epochs = {[surface.index] = "fixture"}
                if fault == "missing_hub" then platform.hub = nil; error("injected missing hub") end
                if fault == "starter" then error("injected starter failure") end
            end}
        platforms[created] = platform
        return platform
    end
    if real_gateway then
        env.prototypes = {space_location = {surfexp_gateway_hub = {}, nauvis = {}, ['solar-system-edge'] = {}}}
        force.unlock_space_location = function(name) unlocked[name] = true end
    else
        modules['core/gateway'] = {evacuate_passengers = function() return {success=true,failures=0} end, arrival_park = function() return nil end}
    end
    modules['utils/game-utils'] = {ACTIVATABLE_ENTITY_TYPES = {}, pcall_warn = function(_, fn) return fn() end, pcall_warn_limited = function(_, fn) return fn() end, delete_platform = function(target)
        deletes = deletes + 1
        if deletion == "throw" then error("injected deletion error") end
        if deletion ~= "success" then return false end
        target.valid = false; target.surface.valid = false; platforms[target.index] = nil; return true
    end}
    modules['utils/surface-lock'] = {
        get_lock_data=function(index) return (env.storage.locked_platforms or {})[index] end,
        destination_hold_owns_surface=function() return false end,
        lock_platform=function(p, f, opts)
            env.storage.locked_platforms=env.storage.locked_platforms or {}
            env.storage.locked_platforms[p.index]={kind=opts.kind,force_name=f.name,surface_index=p.surface.index}
            p.hidden=true;return true
        end,
        complete_cargo_pods = function() return 0, 0, 0 end}
    modules['utils/operation-timing'] = setmetatable({scope = function(_, _, fn, ...) return fn(...) end}, {__index = function() return noop end})
    modules['utils/version-compat'] = {parse = function() return {bucket = "2.1"} end,
        runtime_bucket = function() return "2.1" end, migrate = function(value) return value end,
        check_payload_schema = function() return true end}
    modules['utils/platform-schedule'] = {validate_transfer_payload = function() return true end,
        filter_for_import = function(value) return value end, apply = function()
            return fault ~= "schedule", "injected schedule refusal"
        end, summarize = function() return {record_count=0,interrupt_count=0} end}
    modules['core/import-target'] = {resolve = function() return "nauvis" end}
    modules['utils/util'] = {sum_items = function()
        if fault == "totals" then error("injected totals error") end; return 0
    end, sum_fluids = function() return 0 end}
    local real = {['control']=true,['core/source-recovery']=true,['utils/platform-identity']=true,['core/destination-hold']=true,['core/import-pipeline']=true,['import_phases/entity_creation']=true,['core/import-completion']=true,['core/import-completion-restore']=true,['core/import-reporting']=true,
        ['utils/transfer-receipts']=true,['utils/ship-wait']=true,['core/async-processor']=true,['core/job-results']=true,['core/job-status']=true,['core/gateway']=true}
    env.require = function(path)
        if path == 'modules/clusterio/api' then return {events={on_server_startup='startup',on_instance_updated='updated'},send_json=noop} end
        local key = path:match('^modules/surface_export/(.*)$')
        if real[key] and not modules[key] then modules[key] = assert(loadfile(root .. key .. '.lua', 't', env))() end
        return modules[key] or stub
    end
    local function load(key) return env.require('modules/surface_export/' .. key) end
    return {env=env, load=load, modules=modules, unlocked=unlocked, stats=function() return created,deletes,platform end,
        allow=function() deletion="success" end, reload=function() modules['core/async-processor']=nil;modules['core/import-pipeline']=nil end}
end
local function payload(transfer)
    return {_transferId=transfer,platform={schedule={records={}}},verification={item_counts={},fluid_counts={}},entities={}}
end
local invalid=fixture(nil,'success')
local invalid_id,invalid_error=invalid.load('core/import-pipeline').queue(42,'fixture','player','RCON')
assert(not invalid_id and invalid_error:find('JSON object',1,true))
assert(invalid.stats()==0 and next(invalid.env.storage.async_jobs)==nil,
    'scalar JSON must be rejected before creating a platform or cleanup job')
-- 'starter' is a returned refusal, 'totals' a thrown error; deletion is refused, throws or succeeds.
for _, fault in ipairs({'starter','totals'}) do
  for _, deletion in ipairs({'false','throw','success'}) do
    for _, transfer in ipairs({'transfer',false}) do
        local f=fixture(fault,deletion)
        local input=payload(transfer or nil)
        local id,err=f.load('core/import-pipeline').queue(input,'fixture','player','RCON')
        local _,_,platform=f.stats()
        assert(not id and err, "failed setup queued normal import")
        if deletion=='success' then
            assert(not platform.valid and next(f.env.storage.async_jobs)==nil)
        else
            local _,job=next(f.env.storage.async_jobs)
            assert(job and job.setup_cleanup and job.completion_interrupted, "refused deletion orphaned the new platform")
            assert(job.target_platform==platform and job.setup_cleanup.error, "lost cleanup identity or original failure")
            local hold=f.load('core/destination-hold').get(job.setup_cleanup.hold_id)
            assert(hold and hold.preparation_failed and platform.hidden and platform.paused, "failed setup escaped quarantine")
            assert(not f.load('core/destination-hold').go_live(job.setup_cleanup.hold_id), "unvalidated setup could activate")
            if transfer then
                assert(not f.load('core/import-pipeline').queue(input,'fixture','player','RCON'))
                local count=f.stats();assert(count==1,"replay created a second platform during cleanup")
            end
            f.allow();f.reload()
            f.env.game.tick=job.setup_cleanup.next_tick
            f.load('core/async-processor').process_tick()
            assert(not platform.valid and not f.env.storage.async_jobs[job.job_id], "cleanup did not recover after reload")
            assert(not f.load('core/destination-hold').get(job.setup_cleanup.hold_id), "successful cleanup retained hold")
            local result=f.env.storage.async_job_results[job.job_id]
            assert(result and result.status=='failed' and result.validation.success==false, "cleanup relabeled failed import as success")
        end
    end
  end
end
print('PASS failed setup retains quarantine, retries across reload, and never activates or replays creation')

local f=fixture('starter','false')
f.load('core/import-pipeline').queue(payload('changed'),'fixture','player','RCON')
local _,job=next(f.env.storage.async_jobs)
job.target_platform.surface={valid=true,index=999}
f.allow();f.env.game.tick=job.setup_cleanup.next_tick;f.load('core/async-processor').process_tick()
local _,attempts=f.stats()
assert(attempts==1 and f.env.storage.async_jobs[job.job_id], 'cleanup deleted a changed surface')
print('PASS cleanup refuses a changed platform surface')

for _, deletion in ipairs({'false','success'}) do
    local pending_fixture=fixture('schedule',deletion)
    local pending={type='import',job_id='import_7',started_tick=1,platform_name='fixture',
        force_name='player',setup_pending=true,decoded_data=payload('sectional')}
    pending_fixture.env.storage.async_jobs[pending.job_id]=pending
    pending_fixture.load('core/import-pipeline').process_setup(pending)
    if deletion=='false' then
        assert(pending_fixture.env.storage.async_jobs[pending.job_id]==pending and pending.setup_cleanup,
            'sectional setup lost its existing job identity')
        local status=pending_fixture.load('core/async-processor').get_job_status(pending.job_id)
        assert(status.state=='cleanup-pending' and status.error)
    else
        assert(not pending_fixture.env.storage.async_jobs[pending.job_id])
        assert(pending_fixture.env.storage.async_job_results[pending.job_id].status=='failed')
        local result=pending_fixture.env.storage.async_job_results[pending.job_id]
        assert(result.completion.success==false and result.completion.validation==result.validation,
            'completed cleanup lost the original failed verdict needed by status reconciliation')
        assert(result.completion.force_name=='player','the page refreshes the ships of the wrong force')
    end
end
print('PASS sectional preparation retains its job ID and exposes failed cleanup status')

local successful=fixture(nil,'false')
local successful_id=successful.load('core/import-pipeline').queue(payload('successful'),'fixture','player','RCON')
local _,successful_deletes=successful.stats()
assert(successful_id and successful.env.storage.async_jobs[successful_id] and successful_deletes==0)
assert(not successful.env.storage.async_jobs[successful_id].setup_cleanup)
local cleared=successful.env.storage.async_jobs[successful_id].target_platform.cleared
assert(#cleared==1 and cleared[1].name=='empty-space' and cleared[1].position.x==-5,'the starter floor would fill a gap in the ship')
assert(successful.env.storage.async_jobs[successful_id].target_surface.ignore_surface_conditions==true,
    'surface conditions could hold back a machine while the ship is built')
print('PASS successful setup clears the starter floor, queues normally and never attempts deletion')

local function waited(saved_stop,arrives_at)
    local f,p=fixture(nil,'false'),payload('waits')
    p.platform.schedule={current=2,records={{station='vulcanus'},{station=saved_stop}}}
    p.platform.waited_ticks=3400
    f.modules['utils/platform-schedule'].filter_for_import=function(value)
        if saved_stop=='nauvis' then return value end
        return {current=1,records={value.records[1]}},{stations={saved_stop}}
    end
    if arrives_at then
        f.unlocked[arrives_at]=true
        local gateway=f.modules['core/gateway']
        gateway.arrival_park,gateway.is_gateway=function() return arrives_at end,function() return true end
        gateway.route_schedule=function(_,schedule) return {current=2,records=schedule.records},true end
        gateway.can_resume=function() return true end
    end
    local id=assert(f.load('core/import-pipeline').queue(p,'fixture','player','RCON'))
    return f.env.storage.async_jobs[id].waited
end
assert(waited('nauvis')==3400,'the ship forgets how long it has waited at its stop')
assert(waited('gleba')==nil,'the wait at a stop that this server lacks counts at another one')
assert(waited('nauvis','surfexp_gateway_hub')==nil,'the wait before a route counts at its next stop')
print('PASS the wait for inactivity is carried only to the same stop')

local ordered,records=fixture(nil,'false'),payload('ordered')
for i,kind in ipairs({'item-request-proxy','entity-ghost','container','entity-ghost','inserter'}) do records.entities[i]={entity_id=i,type=kind} end
local ordered_id=assert(ordered.load('core/import-pipeline').queue(records,'fixture','player','RCON'))
local ids={}
for i,record in ipairs(ordered.env.storage.async_jobs[ordered_id].entities_to_create) do ids[i]=record.entity_id end
assert(table.concat(ids,' ')=='1 3 5 2 4','a machine placed after a ghost deletes the ghost: '..table.concat(ids,' '))
print('PASS ghosts are created after machines')

-- 0.13.0-beta.8 also measured the health of creatures. A reading without its record stops the transfer.
local old,sent=fixture(nil,'false'),payload('old')
old.modules['export_scanners/entity-scanner']={is_creature=function(record) return record.type=='unit' end}
old.modules['utils/machine-text']={name=function(record) return record.name end}
sent.entities={{entity_id=1,name='car',type='car'},{entity_id=2,name='small-biter',type='unit'}}
sent.verification.entity_flags={entity_1={damage={health='9'}},entity_2={damage={health='7'}},entity_3={damage={health='5'}}}
local old_job=old.env.storage.async_jobs[assert(old.load('core/import-pipeline').queue(sent,'fixture','player','RCON'))]
local readings=old_job.platform_data.verification.entity_flags
assert(#old_job.entities_to_create==1 and readings.entity_2==nil,'the health of a creature that stays out is still expected')
assert(readings.entity_1 and readings.entity_3,'a machine lost its reading')
print('PASS nothing is expected of the creatures that stay out')

local unbuilt=fixture('before_surface','success')
unbuilt.load('core/import-pipeline').queue(payload('unbuilt'),'fixture','player','RCON')
local _,unbuilt_job=next(unbuilt.env.storage.async_jobs)
assert(unbuilt_job and unbuilt_job.setup_cleanup and not unbuilt_job.target_surface,
    'failure before surface creation lost the platform record')
assert(not unbuilt.load('core/destination-hold').go_live('unbuilt'))
unbuilt.env.game.tick=unbuilt_job.setup_cleanup.next_tick
unbuilt.load('core/async-processor').process_tick()
local _,unbuilt_deletes=unbuilt.stats()
assert(unbuilt_deletes==0 and unbuilt.env.storage.async_jobs[unbuilt_job.job_id],
    'cleanup invented a removable surface or lost the unresolved platform')
print('PASS failure before surface creation retains an unresolved job without inventing a removable surface')

local merged=fixture('schedule','false')
merged.load('core/import-pipeline').queue(payload('merge'),'fixture','player','RCON')
local _,merge_job=next(merged.env.storage.async_jobs)
local merge_platform=merge_job.target_platform
local original_force=merged.env.game.forces.player
local replacement_force={valid=true,name='merged',platforms={[merge_platform.index]=merge_platform}}
original_force.platforms[merge_platform.index]=nil
merged.env.game.forces.merged=replacement_force
merge_platform.force=replacement_force
merged.allow();merged.env.game.tick=merge_job.setup_cleanup.next_tick
merged.load('core/async-processor').process_tick()
assert(merge_platform.valid and merged.env.storage.async_jobs[merge_job.job_id]==merge_job,
    'cleanup lost a surviving platform after its force changed')
assert(merged.load('core/destination-hold').get('merge'), 'cleanup dropped the unresolved hold')
local _,merge_deletes=merged.stats();assert(merge_deletes==1, 'cleanup deleted across a changed force')
assert(not merged.env.storage.async_job_results[merge_job.job_id], 'cleanup claimed completion without deletion')
print('PASS changed force retains cleanup ownership instead of mistaking a roster miss for deletion')

local missing=fixture('missing_hub','false')
missing.load('core/import-pipeline').queue(payload('no-hub'),'fixture','player','RCON')
local _,missing_job=next(missing.env.storage.async_jobs)
local _,first_delete,missing_platform=missing.stats()
assert(first_delete==1 and missing_job and not missing_platform.hub)
assert(missing_platform.hidden and missing_platform.paused, 'missing hub escaped basic quarantine')
assert(not missing.load('core/destination-hold').get('no-hub'), 'missing identity manufactured a remote hold')
missing.env.storage.destination_holds['no-hub']={transfer_id='no-hub',preparation_failed=true,
    platform_index=missing_platform.index,surface_index=missing_platform.surface.index,force_name='player'}
missing.reload()
local recovery=missing.load('core/source-recovery')
recovery.startup()
local unidentified=recovery.begin('new-boot','journal',false)
assert(unidentified.success and unidentified.platforms[1].platformUid==nil and unidentified.platforms[1].jobOwns,
    'unidentified setup gained an identity or lost its owning job')
assert(not missing.env.storage.source_recovery_ready, 'begin opened the recovery gate')
local waiting_export={type='export',job_id='must-wait',started_tick=0}
missing.env.storage.async_jobs[waiting_export.job_id]=waiting_export
missing.allow();missing.env.game.tick=missing_job.setup_cleanup.next_tick
missing.load('control').events.on_tick()
assert(not waiting_export.last_step_tick, 'normal export ran before recovery')
assert(not missing.load('core/destination-hold').get('no-hub'), 'deleted setup retained its legacy hold')
assert(recovery.begin('new-boot','journal',false).success and recovery.finish().success,
    'deleted setup left bootstrap permanently blocked')
local _,retry_delete=missing.stats()
assert(retry_delete==2 and not missing_platform.valid and not missing.env.storage.async_jobs[missing_job.job_id],
    'exact setup references did not permit cleanup after a missing-hub failure')
print('PASS missing-hub setup deletion retries across reload through exact saved job references')

local function routed_job(platform_meta, records, config, policy)
    local routed=fixture(nil,'success',true)
    routed.env.storage.surface_export_config=config
    if policy then routed.modules['core/planet-policy']={is_disabled=function(name) return policy.disabled[name]==true end} end
    local input=payload('route')
    platform_meta.schedule={current=1,records=records}
    input.platform=platform_meta
    local id,err=routed.load('core/import-pipeline').queue(input,'fixture','player','RCON')
    assert(id, tostring(err))
    local _,job=next(routed.env.storage.async_jobs)
    local _,_,platform=routed.stats()
    return job, platform, routed.unlocked
end
local function stops(...) local list={} for i,station in ipairs({...}) do list[i]={station=station} end return list end
local job,routed_platform,unlocked=routed_job({gateway_target='surfexp_gateway_hub',route_stop='nauvis'},stops('nauvis','surfexp_gateway_hub'))
assert(job.park_target=='surfexp_gateway_hub' and routed_platform.space_location=='surfexp_gateway_hub',
    'a route arrival parks at the Gateway')
assert(not unlocked.surfexp_gateway_hub, 'an arrival at the Gateway unlocked it for everybody')
assert(job.resume_route==true and job.route_hold==false and job.route_hold_planet==nil, 'a planet arrival this server has resumes at release')
job=routed_job({gateway_target='surfexp_gateway_hub'},stops('surfexp_gateway_hub','nauvis'))
assert(#job.imported_schedule.records==1 and job.imported_schedule.records[1].station=='nauvis', 'a transfer that names no route stop drops its Gateway stops')
assert(job.resume_route==false and job.route_hold==false, 'a transfer that names no route stop neither resumes nor raises a route hold')
job=routed_job({gateway_target='surfexp_gateway_hub',route_stop='nauvis'},stops('nauvis','surfexp_gateway_hub'),nil,{default_planet='vulcanus',disabled={nauvis=true}})
assert(job.resume_route==false and job.route_hold==true and job.route_hold_planet=='nauvis',
    'a planet arrival this server does not have holds at release and names the planet')
print('PASS a route arrival reaches the import job with its park target and resume flags')

-- The import of a ship that shall arrive at the edge of the solar system. sectional: the upload was accepted before.
local function import_to_edge(sectional, open, target_error)
    local f=fixture(nil,'success',true)
    f.unlocked['solar-system-edge']=open
    f.modules['core/import-target']={resolve=function()
        if target_error then return nil,nil,target_error end
        return 'nauvis','solar-system-edge'
    end}
    local pipeline=f.load('core/import-pipeline')
    local input=payload('edge')
    if not sectional then return f,pipeline.queue(input,'fixture','player','RCON') end
    local pending={type='import',job_id='import_7',started_tick=1,platform_name='fixture',force_name='player',
        setup_pending=true,decoded_data=input,transfer_id='edge',source_instance_id=1}
    f.env.storage.async_jobs.import_7=pending
    pipeline.process_setup(pending)
    return f,f.env.storage.async_jobs.import_7~=nil,(f.env.storage.async_job_results.import_7 or {}).error
end
for _,sectional in ipairs({false,true}) do
    local f,accepted,reason=import_to_edge(sectional,false)
    assert(not accepted and f.stats()==0 and next(f.env.storage.async_jobs)==nil,'a ship was created for a locked place')
    assert(reason=="The place 'solar-system-edge' is not unlocked on the destination server. Choose another place to arrive at.",tostring(reason))
    assert(not f.unlocked['solar-system-edge'],'a refused import unlocked its place')
    if sectional then
        local result=f.env.storage.async_job_results.import_7
        assert(result.status=='failed' and result.completion.success==false and result.completion.transfer_id=='edge'
            and result.completion.source_instance_id==1,'the sender got no verdict, so the original would stay locked')
    end
    f,accepted=import_to_edge(sectional,true)
    local _,_,platform=f.stats()
    assert(accepted and platform.space_location=='solar-system-edge' and platform.paused,'an unlocked place was refused')
    f,accepted,reason=import_to_edge(sectional,true,'Planet is unavailable on this instance: gleba')
    assert(not accepted and f.stats()==0 and next(f.env.storage.async_jobs)==nil and reason:find('gleba',1,true),
        'an unavailable planet left the import without a verdict')
end
print('PASS a locked place refuses the import before a ship is created, and no import unlocks a place')

for _,sectional in ipairs({false,true}) do
    local f=fixture(nil,'success')
    local pipeline,reason=f.load('core/import-pipeline'),nil
    if sectional then
        local pending={type='import',job_id='import_7',started_tick=1,platform_name='fixture',force_name='plaer',setup_pending=true,decoded_data=payload()}
        f.env.storage.async_jobs.import_7=pending
        pipeline.process_setup(pending)
        reason=(f.env.storage.async_job_results.import_7 or {}).error
    else
        reason=select(2,pipeline.queue(payload(),'fixture','plaer','RCON'))
    end
    assert(f.stats()==0 and next(f.env.storage.async_jobs)==nil,'the ship went to another force')
    assert(reason=="There is no force 'plaer' on the destination server. Check the name of the force and import again.",tostring(reason))
end
print('PASS a force that does not exist refuses the import')

-- The player who typed the command. Every import gets one answer, also when the leftover is removed later.
local function ask_in_game(fault,deletion)
    local f,said=fixture(fault,deletion),{}
    f.env.game.get_player=function(index) return index==4 and {print=function(text) said[#said+1]=text end} or nil end
    local input=payload()
    input._requestedBy=4
    f.load('core/import-pipeline').queue(input,'fixture','player','RCON')
    return f,said
end
local _,said=ask_in_game('starter','success')
assert(#said==1 and said[1]:find("The import of 'fixture' failed: Failed to apply starter pack: ",1,true)==1,tostring(said[1]))
f,said=ask_in_game('starter','false')
assert(#said==1 and said[1]=="The import of 'fixture' stopped halfway. Anything that was built is kept, hidden and paused. The server log gives the reason.",tostring(said[1]))
f.allow();_,job=next(f.env.storage.async_jobs);f.env.game.tick=job.setup_cleanup.next_tick;f.load('core/async-processor').process_tick()
assert(not f.env.storage.async_jobs[job.job_id] and #said==1,'the player got two answers')
f,said=ask_in_game(nil,'success')
_,job=next(f.env.storage.async_jobs)
assert(#said==0 and job.requested_by==4,'the import forgot who asked for it')
print('PASS a player who started an import in the game is told once when it fails or stops')

local relay=fixture(nil,'success')
local exported
relay.modules['core/export-pipeline']={queue=function(...) exported=table.pack(...); return 'job-export' end}
assert(relay.load('core/async-processor').queue_export(3,'player','TRANSFER',22,'surfexp_gateway_hub',nil,nil,nil,'vulcanus')=='job-export')
assert(exported[5]=='surfexp_gateway_hub' and exported[9]=='vulcanus', 'the scheduler hands the route stop to the export pipeline')
print('PASS the route stop passes through the export scheduler')
