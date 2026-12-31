const { teamsMatch } = require("./parser");

const MIN_GOALS_RE = /(?:tối\s+thiểu|ít\s+nhất)/i;
const MAX_GOALS_RE = /(?:tối\s+đa|nhiều\s+nhất)/i;

function gradeAsianLine(diff) {
  if (diff > 0.25) return "WIN";
  if (diff === 0.25) return "HALF_WIN";
  if (diff === 0) return "DRAW";
  if (diff === -0.25) return "HALF_LOSS";
  return "LOSS";
}

function resolveTeamMargin(pickTeam, matchResult) {
  if (!pickTeam || !matchResult.homeTeam || !matchResult.awayTeam) return null;

  if (teamsMatch(pickTeam, matchResult.homeTeam)) {
    return matchResult.homeGoals - matchResult.awayGoals;
  }
  if (teamsMatch(pickTeam, matchResult.awayTeam)) {
    return matchResult.awayGoals - matchResult.homeGoals;
  }
  return null;
}

function gradePick(pick, matchResult) {
  if (!pick || !matchResult) {
    return {
      outcome: "NEEDS_LINE",
      confidence: "APPROX",
      reason: "Thiếu dữ liệu kèo hoặc kết quả trận đấu",
    };
  }

  const totalGoals = matchResult.homeGoals + matchResult.awayGoals;

  if (pick.pickType === "DRAW_1X2") {
    const isDraw = matchResult.homeGoals === matchResult.awayGoals;
    return {
      outcome: isDraw ? "WIN" : "LOSS",
      confidence: "EXACT",
      reason: isDraw ? "Hoà 90 phút" : "Không hoà 90 phút",
    };
  }

  if (pick.pickType === "PENALTY") {
    if (!matchResult.penaltyWinner) {
      return {
        outcome: "NEEDS_LINE",
        confidence: "APPROX",
        reason: "Chưa có kết quả luân lưu",
      };
    }
    const won = teamsMatch(pick.team, matchResult.penaltyWinner);
    return {
      outcome: won ? "WIN" : "LOSS",
      confidence: "EXACT",
      reason: won ? "Thắng luân lưu" : "Thua luân lưu",
    };
  }

  if (pick.pickType === "GOALS_OVER") {
    const goalsToCheck =
      pick.period === "ET" && matchResult.extraTimeGoals != null
        ? matchResult.extraTimeGoals
        : totalGoals;

    if (pick.goalLine == null) {
      const marketLine =
        pick.period !== "ET" ? matchResult.odds?.overUnder : null;
      if (marketLine != null && Number.isFinite(marketLine)) {
        const outcome = gradeAsianLine(goalsToCheck - marketLine);
        return {
          outcome,
          confidence: "APPROX",
          reason: `Tổng ${goalsToCheck} bàn vs mốc Tài/Xỉu ${marketLine} (Nhiều bàn)`,
        };
      }
      if (goalsToCheck <= 1) {
        return {
          outcome: "LOSS",
          confidence: "EXACT",
          reason: `Tổng ${goalsToCheck} bàn (Nhiều bàn)`,
        };
      }
      if (goalsToCheck >= 3) {
        return {
          outcome: "WIN",
          confidence: "APPROX",
          reason: `Tổng ${goalsToCheck} bàn (Nhiều bàn)`,
        };
      }
      return {
        outcome: "NEEDS_LINE",
        confidence: "APPROX",
        reason: "Tổng 2 bàn — cần đối chiếu mốc Tài/Xỉu (2 / 2.25 / 2.5)",
      };
    }

    if (MIN_GOALS_RE.test(pick.rawLine || "")) {
      const won = goalsToCheck >= pick.goalLine;
      return {
        outcome: won ? "WIN" : "LOSS",
        confidence: "EXACT",
        reason: `Tổng ${goalsToCheck} bàn vs tối thiểu ${pick.goalLine}`,
      };
    }

    const outcome = gradeAsianLine(goalsToCheck - pick.goalLine);
    return {
      outcome,
      confidence: "EXACT",
      reason: `Tổng ${goalsToCheck} bàn vs Over ${pick.goalLine}`,
    };
  }

  if (pick.pickType === "GOALS_UNDER") {
    const goalsToCheck =
      pick.period === "ET" && matchResult.extraTimeGoals != null
        ? matchResult.extraTimeGoals
        : totalGoals;

    if (pick.goalLine == null) {
      if (goalsToCheck <= 1) {
        return {
          outcome: "WIN",
          confidence: "EXACT",
          reason: `Tổng ${goalsToCheck} bàn (Ít bàn)`,
        };
      }
      const marketLine =
        pick.period !== "ET" ? matchResult.odds?.overUnder : null;
      if (marketLine != null && Number.isFinite(marketLine)) {
        const outcome = gradeAsianLine(marketLine - goalsToCheck);
        return {
          outcome,
          confidence: "APPROX",
          reason: `Tổng ${goalsToCheck} bàn vs mốc Tài/Xỉu ${marketLine} (Ít bàn)`,
        };
      }
      if (goalsToCheck >= 3) {
        return {
          outcome: "LOSS",
          confidence: "EXACT",
          reason: `Tổng ${goalsToCheck} bàn (Ít bàn)`,
        };
      }
      return {
        outcome: "NEEDS_LINE",
        confidence: "APPROX",
        reason: `Tổng 2 bàn — cần đối chiếu mốc Tài/Xỉu (2 / 2.25 / 2.5)`,
      };
    }

    // "Tối đa N bàn" / "Nhiều nhất N bàn" -> <= N is WIN
    if (MAX_GOALS_RE.test(pick.rawLine || "")) {
      const won = goalsToCheck <= pick.goalLine;
      return {
        outcome: won ? "WIN" : "LOSS",
        confidence: "EXACT",
        reason: `Tổng ${goalsToCheck} bàn vs tối đa ${pick.goalLine}`,
      };
    }

    const outcome = gradeAsianLine(pick.goalLine - goalsToCheck);
    return {
      outcome,
      confidence: "EXACT",
      reason: `Tổng ${goalsToCheck} bàn vs Under ${pick.goalLine}`,
    };
  }

  // Team-based picks
  const margin = resolveTeamMargin(pick.team, matchResult);
  if (margin == null) {
    return {
      outcome: "NEEDS_LINE",
      confidence: "APPROX",
      reason: `Không khớp đội "${pick.team}" với ${matchResult.homeTeam} - ${matchResult.awayTeam}`,
    };
  }

  if (pick.pickType === "HANDICAP") {
    if (pick.handicap == null) {
      return {
        outcome: "NEEDS_LINE",
        confidence: "APPROX",
        reason: "Thiếu tỷ lệ chấp",
      };
    }
    const outcome = gradeAsianLine(margin + pick.handicap);
    return {
      outcome,
      confidence: "EXACT",
      reason: `Hiệu số ${margin >= 0 ? "+" : ""}${margin}, chấp ${pick.handicap >= 0 ? "+" : ""}${pick.handicap}`,
    };
  }

  if (pick.pickType === "WIN") {
    if (margin >= 2) {
      return {
        outcome: "WIN",
        confidence: "EXACT",
        reason: `Thắng cách biệt ${margin} bàn`,
      };
    }
    if (margin === 1) {
      return {
        outcome: "WIN",
        confidence: "APPROX",
        reason: "Thắng 1 bàn (✅ nếu -0.5; ✅50% nếu -0.75; Hoà nếu -1)",
      };
    }
    if (margin === 0) {
      return {
        outcome: "LOSS",
        confidence: "APPROX",
        reason: "Hoà (❌ nếu -0.5; ❌50% nếu -0.25)",
      };
    }
    return {
      outcome: "LOSS",
      confidence: "EXACT",
      reason: `Thua cách biệt ${Math.abs(margin)} bàn`,
    };
  }

  if (pick.pickType === "BIG_WIN") {
    if (margin >= 2) {
      return {
        outcome: "WIN",
        confidence: "EXACT",
        reason: `Thắng cách biệt ${margin} bàn`,
      };
    }
    if (margin === 1) {
      return {
        outcome: "NEEDS_LINE",
        confidence: "APPROX",
        reason: "Thắng đúng 1 bàn — cần đối chiếu kèo chấp (-1 / -1.25 / -1.5)",
      };
    }
    return {
      outcome: "LOSS",
      confidence: "EXACT",
      reason: "Không thắng",
    };
  }

  if (pick.pickType === "DRAW_OR_WIN") {
    if (margin > 0) {
      return { outcome: "WIN", confidence: "EXACT", reason: "Đội chọn thắng" };
    }
    if (margin === 0) {
      return { outcome: "DRAW", confidence: "EXACT", reason: "Hoà (kèo +0)" };
    }
    return { outcome: "LOSS", confidence: "EXACT", reason: "Đội chọn thua" };
  }

  if (pick.pickType === "GET_POINT") {
    if (margin > 0) {
      return { outcome: "WIN", confidence: "EXACT", reason: "Đội chọn thắng" };
    }
    if (margin === 0) {
      return {
        outcome: "WIN",
        confidence: "APPROX",
        reason: "Hoà (có điểm; có thể là Hoà/Thắng nửa nếu kèo thực tế +0 / +0.25)",
      };
    }
    if (margin === -1) {
      return {
        outcome: "LOSS",
        confidence: "APPROX",
        reason: "Thua 1 bàn (có thể Thua nửa/Hoà nếu kèo thực tế +0.75 / +1)",
      };
    }
    return {
      outcome: "LOSS",
      confidence: "EXACT",
      reason: `Thua cách biệt ${Math.abs(margin)} bàn`,
    };
  }

  if (pick.pickType === "NO_HEAVY_LOSS") {
    if (pick.maxLossMargin != null) {
      if (margin > -pick.maxLossMargin) {
        return {
          outcome: "WIN",
          confidence: "EXACT",
          reason: `Không thua quá ${pick.maxLossMargin} bàn`,
        };
      }
      if (margin === -pick.maxLossMargin) {
        return {
          outcome: "DRAW",
          confidence: "APPROX",
          reason: `Thua đúng ${pick.maxLossMargin} bàn (hoà tiền kèo +${pick.maxLossMargin})`,
        };
      }
      return {
        outcome: "LOSS",
        confidence: "EXACT",
        reason: `Thua cách biệt ${Math.abs(margin)} bàn`,
      };
    }

    if (margin >= 0) {
      return { outcome: "WIN", confidence: "EXACT", reason: "Không thua" };
    }
    if (margin === -1) {
      return {
        outcome: "WIN",
        confidence: "APPROX",
        reason: "Thua 1 bàn (không thua đậm; phụ thuộc kèo +1 / +1.25 / +1.5)",
      };
    }
    if (margin === -2) {
      return {
        outcome: "NEEDS_LINE",
        confidence: "APPROX",
        reason: "Thua 2 bàn — cần đối chiếu kèo chấp (+1.5 / +1.75 / +2)",
      };
    }
    return {
      outcome: "LOSS",
      confidence: "EXACT",
      reason: `Thua đậm cách biệt ${Math.abs(margin)} bàn`,
    };
  }

  return {
    outcome: "NEEDS_LINE",
    confidence: "APPROX",
    reason: `Loại kèo ${pick.pickType} cần tỷ lệ kèo lúc live (${pick.liveScore || "N/A"})`,
  };
}

module.exports = {
  gradePick,
};
