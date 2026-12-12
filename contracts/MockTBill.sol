// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

interface IERC20 {
    function transfer(address to, uint256 amount) external returns (bool);
    function transferFrom(address from, address to, uint256 amount) external returns (bool);
    function balanceOf(address who) external view returns (uint256);
}

/// TESTNET ONLY. A stand-in for a tokenized US Treasury bill, for the 3riKE Pay proof of concept.
/// One token is worth `nav()` USDC (6 decimals), which starts at 1.000000 and grows at `rateBps` a year, so the
/// holder earns "interest" as the price rises. Buy with USDC, redeem for USDC from the contract's own USDC balance
/// (the owner tops it up from a faucet). Not an investment product and not audited.
contract MockTBill {
    string public constant name = "Mock US Treasury Bill";
    string public constant symbol = "tTBILL";
    uint8 public constant decimals = 6;
    uint256 public totalSupply;
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;

    IERC20 public immutable usdc;
    uint256 public immutable startedAt;
    uint256 public immutable rateBps;

    event Transfer(address indexed from, address indexed to, uint256 value);
    event Approval(address indexed owner, address indexed spender, uint256 value);

    constructor(address usdc_, uint256 rateBps_) {
        usdc = IERC20(usdc_);
        rateBps = rateBps_;
        startedAt = block.timestamp;
    }

    /// USDC units (6 decimals) one whole token is worth right now.
    function nav() public view returns (uint256) {
        return 1e6 + (1e6 * rateBps * (block.timestamp - startedAt)) / (10_000 * 365 days);
    }

    function buy(uint256 usdcIn) external returns (uint256 out) {
        out = (usdcIn * 1e6) / nav();
        require(out > 0, "too small");
        require(usdc.transferFrom(msg.sender, address(this), usdcIn), "usdc in failed");
        totalSupply += out;
        balanceOf[msg.sender] += out;
        emit Transfer(address(0), msg.sender, out);
    }

    function redeem(uint256 tokens) external returns (uint256 usdcOut) {
        require(balanceOf[msg.sender] >= tokens, "balance");
        usdcOut = (tokens * nav()) / 1e6;
        balanceOf[msg.sender] -= tokens;
        totalSupply -= tokens;
        emit Transfer(msg.sender, address(0), tokens);
        require(usdc.transfer(msg.sender, usdcOut), "reserve too low");
    }

    function transfer(address to, uint256 v) external returns (bool) {
        balanceOf[msg.sender] -= v;
        balanceOf[to] += v;
        emit Transfer(msg.sender, to, v);
        return true;
    }

    function approve(address s, uint256 v) external returns (bool) {
        allowance[msg.sender][s] = v;
        emit Approval(msg.sender, s, v);
        return true;
    }

    function transferFrom(address f, address to, uint256 v) external returns (bool) {
        uint256 a = allowance[f][msg.sender];
        if (a != type(uint256).max) allowance[f][msg.sender] = a - v;
        balanceOf[f] -= v;
        balanceOf[to] += v;
        emit Transfer(f, to, v);
        return true;
    }
}
