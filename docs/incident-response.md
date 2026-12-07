# Incident response (operator runbook)

Principle: ONYX holds nothing durable, so containment is usually **restart and rotate**.

| Situation                                      | Actions                                                                                                                                                                      |
| ---------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Suspected vulnerability exploited              | restart service (wipes all state), stop exposure (`systemctl stop onyx`, close Tor service), preserve proxy/system logs only as needed, patch, redeploy, publish an advisory |
| Tor key leaked                                 | stop tor, delete `HiddenServiceDir`, restart for a new address, tell users; old address must be treated as hostile                                                           |
| Abusive flood                                  | lower `MAX_SESSIONS`/rate limits, restart, consider temporary offline; limits are per-session, not per-IP                                                                    |
| Malicious client code suspected (supply chain) | take the site down, rebuild from a verified commit, `npm audit`, review recent dependency/Action changes                                                                     |
| Host compromise                                | assume memory contents (including live room keys? no: keys never reach the server; but ciphertext and metadata may) were read; rebuild host, rotate Tor keys                 |
| Legal request                                  | respond according to your jurisdiction; ONYX can only provide what is in RAM at that moment (ciphertext and metadata)                                                        |

Reporting a vulnerability in the software: see [../SECURITY.md](../SECURITY.md). Do not include real
messages, tokens or keys in reports.
