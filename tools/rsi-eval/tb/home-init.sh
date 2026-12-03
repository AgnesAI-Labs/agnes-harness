# Fresh AGH home + the tb-pk profile (same as tbpk_agents.AghAgent). Needs AGH_HOME, TB_BASE, TB_MODEL.
set -e
mkdir -m 700 $AGH_HOME
printf "{\"version\":1,\"instanceId\":\"%s\"}\n" "$(cat /proc/sys/kernel/random/uuid)" > $AGH_HOME/home-layout.json
chmod 600 $AGH_HOME/home-layout.json
mkdir -m 700 $AGH_HOME/profiles $AGH_HOME/profiles/local-dev
cat > $AGH_HOME/profiles/local-dev/profile.yaml <<P
{"name":"local-dev","adapters":{"secrets":{"kind":"env"}},"provider":{"package":"@agnes/ai","routes":[{"route":"agrouter","api":"openai-completions","baseUrl":"$TB_BASE","credentialRef":"secret://tb-pk/key","models":[{"id":"$TB_MODEL","name":"$TB_MODEL","api":"openai-completions","route":"agrouter","baseUrl":"$TB_BASE","reasoning":true,"input":["text"],"cost":{"input":0,"output":0,"cacheRead":0,"cacheWrite":0},"contextWindow":1000000,"maxTokens":256000,"toolCallFormats":["native"],"thinkingReplay":"native","contract_id":null}]}]}}
P
