"""Reproduce illustrative plots using the extension's own planner and noise budget.
Requires matplotlib only for documentation, not to run Forge Sigma Reset.
"""
import sys
from pathlib import Path
import math
import matplotlib
matplotlib.use("Agg")
import matplotlib.pyplot as plt
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
from forge_sigma_reset import extract, resolve, plan, Run, Reset, rewind_budget, coefficient

OUT = Path(__file__).parent
n = 30
s = [(14.61464**(1/7) + i/(n-1)*(0.0292**(1/7)-14.61464**(1/7)))**7
     for i in range(n)] + [0.]
plt.rcParams.update({"font.size": 10, "axes.spines.right": False, "axes.spines.top": False,
                     "axes.labelcolor": "#293244", "text.color": "#293244",
                     "axes.edgecolor": "#a5afbf", "xtick.color": "#485365",
                     "ytick.color": "#485365", "figure.facecolor": "white"})
purple, teal, gray, orange = "#7847b7", "#087c86", "#8490a0", "#d27719"

def timeline(ax, tag, start, title):
    ops, total, _ = plan(n, resolve(extract(tag), s, start), start)
    ax.plot(range(n-start+1), s[start:], color=gray, ls="--", lw=2, label="Without reset")
    t = 0
    for op in ops:
        if isinstance(op, Run):
            steps = len(op.positions)-1
            ax.plot(range(t,t+steps+1), [s[i] for i in op.positions], color=purple, lw=2.6,
                    label="With reset" if t==0 else None)
            t += steps
        else:
            ax.plot([t,t],[s[op.at],s[op.to]], color=orange, lw=2.6, marker="o", ms=4, zorder=4)
            ax.annotate(f"Position {op.at} → {op.to}", (t,s[op.to]), xytext=(9,9),
                        textcoords="offset points", fontsize=9, color=orange)
    ax.scatter([total],[0],color=purple,zorder=5)
    ax.set_title(title, loc="left", weight="bold", fontsize=11, pad=11)
    ax.set_xlabel("Executed denoising transitions")
    ax.set_ylabel("Scheduler sigma")
    ax.set_ylim(-.5,16)
    ax.set_xlim(0,total+2)
    ax.grid(alpha=.18)
    ax.legend(frameon=False, loc="upper right")
    ax.text(.97,.50,f"{n-start} → {total} transitions",transform=ax.transAxes,ha="right",
            color=purple,fontsize=10,weight="bold")

fig, axs=plt.subplots(1,2,figsize=(10,3.8),layout="constrained")
timeline(axs[0],"<reset:15:5>",0,"txt2img · <reset:15:5>")
timeline(axs[1],"<reset:0.5:abs0.8>",17,"img2img strength 0.4 · absolute reset")
fig.suptitle("Rewind the noise schedule, keep the original endpoint", fontsize=15, weight="bold")
fig.savefig(OUT/"sigma-trajectories.png",dpi=115)
plt.close(fig)

def noise_series(mode):
    resets=resolve(extract(f"<reset:15:5:{mode}>"),s)
    ops,total,_=plan(n,resets)
    normal, added, t=[],[],0
    for i,op in enumerate(ops):
        if isinstance(op,Run):
            pairs=list(zip(op.positions,op.positions[1:]))
            for j,(a,b) in enumerate(pairs):
                value=coefficient("sample_euler_ancestral",s[a],s[b])
                if j==len(pairs)-1 and i+1<len(ops) and isinstance(ops[i+1],Reset):
                    _,cap,extra,_=rewind_budget(ops[i+1],s,"sample_euler_ancestral",1,1,False,(s[a],s[b]))
                    normal.append(value*cap); added.append(extra); continue
                normal.append(value); added.append(0)
    return normal,added,[math.hypot(a,b) for a,b in zip(normal,added)]
fig,axs=plt.subplots(1,2,figsize=(10,3.7),sharey=True,layout="constrained")
for ax,mode in zip(axs,["matched","exact"]):
    normal,extra,combined=noise_series(mode)
    x=list(range(1,41))
    ax.plot(x,normal,color=teal,lw=2,label="Native final noise SD")
    ax.plot(x,combined,color=purple,lw=1.8,ls="--",label="Combined independent SD")
    ax.vlines(15,0,extra[14],color=orange,lw=3,label="Extra reset noise SD")
    ax.scatter([15],[combined[14]],color=purple,zorder=5)
    ax.axvline(15,color=gray,ls=":",alpha=.6)
    ax.set_title(f"{mode.capitalize()} mode",loc="left",weight="bold")
    ax.set_xlabel("Executed transition (reset at 15)")
    ax.grid(alpha=.18)
    ax.set_xlim(1,40)
    ax.legend(frameon=False,fontsize=8,loc="upper right")
axs[0].set_ylabel("Fresh Gaussian noise standard deviation")
fig.suptitle("Euler a / illustrative Karras schedule · eta = s_noise = 1", fontsize=14, weight="bold")
fig.savefig(OUT/"noise-injection.png",dpi=115)
plt.close(fig)
