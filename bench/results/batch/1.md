| | connections | rooms | events in one commit | commits/s | events/s | WAL bytes per event |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| as it is | 1 | 1 | 1 | 874 | 874 | 4124 |
| as it is | 20 | 1 | 1 | 667 | 667 | 4696 |
| as it is | 20 | 100 | 1 | 4993 | 4993 | 2527 |
| a room's sends put together | 1 | 1 | 4 | 583 | 2331 | 2571 |
| a room's sends put together | 1 | 1 | 16 | 345 | 5524 | 1591 |
| a room's sends put together | 1 | 1 | 64 | 139 | 8871 | 1362 |
| several rooms, each put together | 8 | 100 | 16 | 1731 | 27693 | 1146 |
| synchronous_commit = off | 1 | 1 | 1 | 1452 | 1452 | 4671 |
| synchronous_commit = off | 20 | 1 | 1 | 1384 | 1384 | 4837 |
| synchronous_commit = off | 20 | 100 | 1 | 2953 | 2953 | 4296 |
| without events_sender | 20 | 100 | 1 | 4342 | 4342 | 1952 |
| without events_sender, put together | 8 | 100 | 16 | 1673 | 26767 | 869 |
| nor events_top_score | 20 | 100 | 1 | 5596 | 5596 | 1727 |
| nor events_top_score, put together | 8 | 100 | 16 | 2219 | 35506 | 750 |
| nor events_top_level | 20 | 100 | 1 | 5846 | 5846 | 1872 |
| nor events_top_level, put together | 8 | 100 | 16 | 2444 | 39098 | 699 |
