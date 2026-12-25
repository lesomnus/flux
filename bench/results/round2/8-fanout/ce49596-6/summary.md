| run | n | ops/s (min..max) | p50 ms | p90 | p99 | max | CPU server / PG / bench / other | errors |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- | --- |
| fanout-1000x100 | 1 | 100 (100..100) | 4.7 | 17.8 | 57.1 | 85 | 1.7 / 0.1 / 2.1 / 2.6 |  |
| fanout-1000x100: deliveries | 1 | 100002 (100002..100002) | 10.7 | 25.6 | 68.7 | 154 | 1.7 / 0.1 / 2.1 / 2.6 |  |

| run | expected | undelivered | out of order | gaps seen | fills | filled | bye: slow | dropped |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| fanout-1000x100 | 1200000 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
