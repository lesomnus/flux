| run | n | ops/s (min..max) | p50 ms | p90 | p99 | max | CPU server / PG / bench / other | errors |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- | --- |
| fanout-1000x100 | 1 | 100 (100..100) | 48.0 | 185.6 | 364.9 | 709 | 1.4 / 0.1 / 1.3 / 4.8 |  |
| fanout-1000x100: deliveries | 1 | 100634 (100634..100634) | 76.5 | 251.7 | 541.1 | 1161 | 1.4 / 0.1 / 1.3 / 4.8 |  |

| run | expected | undelivered | out of order | gaps seen | fills | filled | bye: slow | dropped |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| fanout-1000x100 | 1200000 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
