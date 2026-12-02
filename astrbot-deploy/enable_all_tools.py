"""Enable all tools in group-assistant persona."""
import json
import astr

t = astr.token()
c, r = astr.call('GET', '/api/v1/tools', token=t)
tools = r['data'] if isinstance(r['data'], list) else r['data']['tools']
all_tools = [x['name'] for x in tools if x.get('active')]

c, r = astr.call('GET', '/api/v1/personas/group-assistant', token=t)
persona = r['data']

c, r = astr.call('PUT', '/api/v1/personas/group-assistant',
                 {'system_prompt': persona['system_prompt'], 'tools': all_tools}, t)
assert c == 200 and r.get('status') == 'ok', r

c, r = astr.call('GET', '/api/v1/personas/group-assistant', token=t)
persona = r['data']
print(f"Enabled {len(persona['tools'])} tools:")
print('\n'.join(sorted(persona['tools'])))
