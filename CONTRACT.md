# SIGNUM 2080 — Contract Tehnic de Date (v1.0)

## 1. Input către `analyzeSession(payload)` (Trimis de P2 / Canvas)
```json
{
  "sessionHash": "a3f9c8...",
  "nodes": [
    { "id": 1, "x": 100, "y": 120 },
    { "id": 2, "x": 320, "y": 110 },
    { "id": 3, "x": 310, "y": 340 },
    { "id": 4, "x": 120, "y": 330 }
  ],
  "shiftedNode": {
    "id": 4,
    "oldX": 120,
    "oldY": 330,
    "newX": 155,
    "newY": 310,
    "perturbationTime": 2410.5
  },
  "pass1": [
    { "x": 101.2, "y": 121.0, "t": 100.0, "pressure": 0.32, "pointerType": "pen" }
  ],
  "pass2": [
    { "x": 100.8, "y": 119.5, "t": 2100.0, "pressure": 0.35, "pointerType": "pen" }
  ]
}